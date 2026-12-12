// API keys: list, create, narrow, rotate, revoke (shared/api.ts). Keys are
// Better Auth's api-key plugin (apps/worker/api/key-store.ts): it generates,
// hashes, updates and disables them; these routes add Kinema's rules.
//
// Visibility: members see and manage their own keys; admins see every key and
// may revoke any, but only edit or rotate their own (rotating someone else's
// key would hand over a secret that acts as them).
//
// No escalation: a key that calls these endpoints can only create, edit or
// rotate keys whose scopes ⊆ its own effective scopes and whose constraints
// are at least as narrow as its own (folders inside its folders, kinds and
// IP ranges inside its own, a rate limit no higher, an expiry no later). On
// create, a constraint left null inherits the calling key's, and the expiry
// is clamped to the calling key's. A signed-in (Access) user is capped by
// their role's scopes only. PATCH only ever narrows the key being edited.
//
// Rotating issues a new key (new id and secret, same name, scopes, limits
// and expiry) and revokes the old one: the plugin can't replace a key's secret.
import { desc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import {
	type ApiKey,
	type ApiKeyConstraints,
	type ApiKeySecretResponse,
	createApiKeyBody,
	SCOPE_PRESETS,
	updateApiKeyBody,
} from "#shared/api.ts";
import type { ListResponse, UserSummary, VideoKind } from "#shared/contract.ts";
import type { PlatformQuery } from "#shared/operations/platform.ts";
import { DEFAULT_KEY_RATE_LIMIT } from "../auth.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db, UserRow } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { projects } from "../db/schema.ts";
import { emitEvent } from "../events/emit.ts";
import { type AppEnv, apiError, type Principal } from "../http.ts";
import { createAuth } from "../signin/better-auth.ts";
import { isAdmin, parseBody } from "./access.ts";
import { type Cidr, cidrWithin, parseCidr } from "./cidr.ts";
import { cursorOffset, offsetPage, operationQuery, parseQuery } from "./conventions.ts";
import { keyConstraints, keyUnusableReason, projectChain, sortScopes } from "./key-scope.ts";
import {
	type ApiKeyRow,
	issueKey,
	type KeyChanges,
	loadKey,
	secondsUntil,
	toKeyRow,
	updateKey,
} from "./key-store.ts";
import { loadUsersById, toUserSummary } from "./mappers.ts";

export const keysRoutes = new Hono<AppEnv>();

const DAY_MS = 24 * 60 * 60 * 1000;

export function toApiKey(row: ApiKeyRow, owner: UserRow | UserSummary | undefined): ApiKey {
	return {
		id: row.id,
		name: row.name,
		hint: row.hint,
		scopes: sortScopes(row.scopes),
		constraints: keyConstraints(row),
		owner: toUserSummary(owner),
		createdByKeyId: row.createdByKeyId,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		lastUsedAt: row.lastUsedAt,
		revokedAt: row.revokedAt,
	};
}

type KeyEventType = "key.created" | "key.updated" | "key.rotated" | "key.revoked";

/** Keys aren't per team; their events go to the caller's (implicit) team. */
async function emitKeyEvent(c: Context<AppEnv>, type: KeyEventType, key: ApiKey, previous?: ApiKey) {
	const team = await currentTeam(c.get("db"));
	emitEvent(c, { type, teamId: team.id, data: previous ? { key, previous } : { key } });
}

function outside(message: string): never {
	apiError(403, "outside_key_constraints", message);
}

function parseCidrs(values: readonly string[]): Cidr[] {
	return values.map((value) => {
		const cidr = parseCidr(value);
		if (!cidr)
			apiError(400, "invalid_body", `constraints.allowedIps: "${value}" isn't an IP address or CIDR range.`);
		return cidr;
	});
}

/** Every folder must exist (400 for a signed-in user; a key gets 403 below, like any folder it can't see). */
async function requireFoldersExist(db: Db, folderIds: readonly string[]): Promise<void> {
	for (const id of folderIds) {
		const row = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).get();
		if (!row) apiError(400, "invalid_folder", `Folder ${id} doesn't exist.`);
	}
}

/**
 * Is `inner` at least as narrow as `outer`? Returns a reason when it isn't.
 * null fields in `outer` mean no limit; a null rate limit means the default.
 */
async function narrowerProblem(
	db: Db,
	inner: ApiKeyConstraints,
	outer: ApiKeyConstraints,
): Promise<string | null> {
	if (outer.folderIds) {
		if (!inner.folderIds) return "it must be limited to folders inside the limiting key's folders";
		const allowed = outer.folderIds;
		for (const id of inner.folderIds) {
			const chain = await projectChain(db, id);
			if (!chain.some((ancestor) => allowed.includes(ancestor))) {
				return "its folders must be inside the limiting key's folders";
			}
		}
	}
	if (outer.videoKinds) {
		const kinds: readonly VideoKind[] = outer.videoKinds;
		if (!inner.videoKinds?.every((k) => kinds.includes(k))) {
			return "its video kinds must be within the limiting key's";
		}
	}
	if (outer.allowedIps) {
		const outerRanges = parseCidrs(outer.allowedIps);
		if (!inner.allowedIps) return "it must be limited to IP ranges inside the limiting key's";
		for (const range of parseCidrs(inner.allowedIps)) {
			if (!outerRanges.some((o) => cidrWithin(range, o))) {
				return "its IP ranges must be inside the limiting key's";
			}
		}
	}
	const innerLimit = inner.rateLimitPerMinute ?? DEFAULT_KEY_RATE_LIMIT;
	const outerLimit = outer.rateLimitPerMinute ?? DEFAULT_KEY_RATE_LIMIT;
	if (innerLimit > outerLimit) return `its rate limit can't be above ${outerLimit} per minute`;
	return null;
}

function missingScopes(wanted: readonly string[], allowed: ReadonlySet<string>): string[] {
	return wanted.filter((s) => !allowed.has(s));
}

/** The calling key may only touch keys no broader than itself (itself included). */
async function requireWithinCaller(
	db: Db,
	principal: Principal,
	target: ApiKeyRow,
	verb: string,
): Promise<void> {
	const caller = principal.key;
	if (!caller || caller.id === target.id) return;
	const missing = missingScopes(target.scopes, principal.effectiveScopes);
	if (missing.length > 0) {
		apiError(403, "insufficient_scope", `This API key can't ${verb} a key with ${missing.join(", ")}.`);
	}
	const problem = await narrowerProblem(db, keyConstraints(target), keyConstraints(caller));
	if (problem) outside(`This API key can't ${verb} that key: ${problem}.`);
	if (caller.expiresAt !== null && (target.expiresAt === null || target.expiresAt > caller.expiresAt)) {
		outside(`This API key can't ${verb} a key that outlives it.`);
	}
}

/** A key the caller may edit or rotate: their own, not revoked. Others' keys are 404 (403 for admins, who can see them). */
async function ownKeyOr404(c: Context<AppEnv>): Promise<ApiKeyRow> {
	const user = c.get("user");
	const key = await loadKey(c.get("db"), c.req.param("keyId") ?? "");
	if (!key || (key.userId !== user.id && !isAdmin(user))) apiError(404, "not_found", "API key not found.");
	if (key.userId !== user.id) apiError(403, "forbidden", "You can only change your own API keys.");
	if (key.revokedAt !== null) apiError(409, "api_key_revoked", "This API key has been revoked.");
	return key;
}

// GET /api/keys -> { data: ApiKey[], nextCursor } (own keys; every key for admins), newest first
keysRoutes.get("/keys", async (c) => {
	const db = c.get("db");
	const user = c.get("user");
	const query = parseQuery(c, operationQuery("keys.list")) as PlatformQuery<"keys.list">;
	const offset = cursorOffset(query.cursor);
	const select = db.select().from(apiKeys);
	const rows = await (isAdmin(user) ? select : select.where(eq(apiKeys.referenceId, user.id)))
		.orderBy(desc(apiKeys.createdAt), desc(apiKeys.id))
		.limit(query.limit + 1)
		.offset(offset);
	const page = offsetPage(rows.map(toKeyRow), query.limit, offset);
	const owners = await loadUsersById(
		db,
		page.data.map((r) => r.userId),
	);
	return c.json<ListResponse<ApiKey>>({
		data: page.data.map((row) => toApiKey(row, owners.get(row.userId))),
		nextCursor: page.nextCursor,
	});
});

// POST /api/keys createApiKeyBody -> ApiKeySecretResponse
keysRoutes.post("/keys", async (c) => {
	const db = c.get("db");
	const principal = c.get("principal");
	const user = principal.user;
	const body = await parseBody(c, createApiKeyBody);

	const scopes = sortScopes([...(body.scopes ?? []), ...(body.preset ? SCOPE_PRESETS[body.preset] : [])]);
	if (scopes.length === 0) apiError(400, "invalid_body", "Give scopes, a preset, or both.");
	const missing = missingScopes(scopes, principal.effectiveScopes);
	if (missing.length > 0) {
		apiError(403, "insufficient_scope", `You can't grant ${missing.join(", ")}: you don't have it.`);
	}

	const caller = principal.key;
	const ceiling = caller ? keyConstraints(caller) : null;
	const requested = body.constraints;
	const constraints: ApiKeyConstraints = {
		folderIds: requested.folderIds ? [...new Set(requested.folderIds)] : (ceiling?.folderIds ?? null),
		videoKinds: requested.videoKinds ? [...new Set(requested.videoKinds)] : (ceiling?.videoKinds ?? null),
		allowedIps: requested.allowedIps ? [...new Set(requested.allowedIps)] : (ceiling?.allowedIps ?? null),
		rateLimitPerMinute: requested.rateLimitPerMinute ?? ceiling?.rateLimitPerMinute ?? null,
	};
	if (constraints.allowedIps) parseCidrs(constraints.allowedIps);
	if (ceiling) {
		const problem = await narrowerProblem(db, constraints, ceiling);
		if (problem) outside(`A key created by this API key can't be broader than it: ${problem}.`);
	}
	// A folder-limited caller already got 403 for any folder it can't see, missing ones included.
	if (constraints.folderIds && !ceiling?.folderIds) await requireFoldersExist(db, constraints.folderIds);

	const now = Date.now();
	const expiresAt = body.expiresInDays === null ? null : now + body.expiresInDays * DAY_MS;
	// A key made by a key can't outlive it.
	const clamped = caller && caller.expiresAt !== null && (expiresAt === null || expiresAt > caller.expiresAt);

	const { row, secret } = await issueKey(createAuth(c.env, c.req.raw, db), {
		userId: user.id,
		name: body.name,
		scopes,
		constraints,
		createdByKeyId: caller?.id ?? null,
		expiresInSeconds: clamped
			? secondsUntil(caller.expiresAt, now)
			: body.expiresInDays === null
				? null
				: body.expiresInDays * (DAY_MS / 1000),
	});
	const key = toApiKey(row, user);
	await emitKeyEvent(c, "key.created", key);
	return c.json<ApiKeySecretResponse>({ key, secret }, 201);
});

// PATCH /api/keys/:keyId updateApiKeyBody -> { key: ApiKey } (rename, or narrow scopes, constraints, expiry)
keysRoutes.patch("/keys/:keyId", async (c) => {
	const db = c.get("db");
	const principal = c.get("principal");
	const target = await ownKeyOr404(c);
	const body = await parseBody(c, updateApiKeyBody);

	const changes: KeyChanges = {};
	if (body.name !== undefined) changes.name = body.name;
	let scopes = target.scopes;
	if (body.scopes !== undefined) {
		scopes = sortScopes(body.scopes);
		const widened = missingScopes(scopes, new Set(target.scopes));
		if (widened.length > 0) {
			apiError(403, "insufficient_scope", `Scopes can only be removed, not added (${widened.join(", ")}).`);
		}
		changes.scopes = scopes;
	}
	const current = keyConstraints(target);
	// updateApiKeyBody has no defaults, so a constraint left out is undefined
	// (unchanged); null means "no limit" and only passes if it doesn't widen.
	const requested = Object.fromEntries(
		Object.entries(body.constraints ?? {}).filter(([, value]) => value !== undefined),
	) as Partial<ApiKeyConstraints>;
	const next: ApiKeyConstraints = { ...current, ...requested };
	if (Object.keys(requested).length > 0) {
		if (next.allowedIps) parseCidrs(next.allowedIps);
		if (requested.folderIds && !principal.key?.folderIds) await requireFoldersExist(db, requested.folderIds);
		const problem = await narrowerProblem(db, next, current);
		if (problem) outside(`Constraints can only be narrowed: ${problem}.`);
		changes.constraints = next;
	}
	let expiresAt = target.expiresAt;
	if (body.expiresAt !== undefined) {
		if (target.expiresAt !== null && (body.expiresAt === null || body.expiresAt > target.expiresAt)) {
			outside("The expiry can only be brought forward.");
		}
		expiresAt = body.expiresAt;
		changes.expiresAt = expiresAt;
	}
	// The key as it would be after this edit must fit inside the calling key.
	await requireWithinCaller(db, principal, { ...target, ...next, scopes, expiresAt }, "edit");

	if (Object.keys(changes).length === 0)
		return c.json<{ key: ApiKey }>({ key: toApiKey(target, principal.user) });
	const row = await updateKey(createAuth(c.env, c.req.raw, db), target, changes);
	const key = toApiKey(row, principal.user);
	await emitKeyEvent(c, "key.updated", key, toApiKey(target, principal.user));
	return c.json<{ key: ApiKey }>({ key });
});

// POST /api/keys/:keyId/rotate -> ApiKeySecretResponse: a new key (new id and
// secret; same name, scopes, limits and expiry), and the old one revoked at once
keysRoutes.post("/keys/:keyId/rotate", async (c) => {
	const db = c.get("db");
	const principal = c.get("principal");
	const target = await ownKeyOr404(c);
	if (keyUnusableReason(target) === "expired") apiError(409, "api_key_expired", "This API key has expired.");
	await requireWithinCaller(db, principal, target, "rotate");
	const auth = createAuth(c.env, c.req.raw, db);
	const { row, secret } = await issueKey(auth, {
		userId: target.userId,
		name: target.name,
		scopes: target.scopes,
		constraints: keyConstraints(target),
		createdByKeyId: target.createdByKeyId,
		expiresInSeconds: secondsUntil(target.expiresAt),
	});
	const revoked = await updateKey(auth, target, { revokedAt: Date.now() });
	const key = toApiKey(row, principal.user);
	await emitKeyEvent(c, "key.rotated", key, toApiKey(revoked, principal.user));
	return c.json<ApiKeySecretResponse>({ key, secret });
});

// DELETE /api/keys/:keyId -> { key: ApiKey } (revoke; own keys, or any key for admins; repeat calls are no-ops)
keysRoutes.delete("/keys/:keyId", async (c) => {
	const db = c.get("db");
	const user = c.get("user");
	const target = await loadKey(db, c.req.param("keyId"));
	if (!target || (target.userId !== user.id && !isAdmin(user)))
		apiError(404, "not_found", "API key not found.");
	const owners = await loadUsersById(db, [target.userId]);
	if (target.revokedAt !== null) {
		return c.json<{ key: ApiKey }>({ key: toApiKey(target, owners.get(target.userId)) });
	}
	const row = await updateKey(createAuth(c.env, c.req.raw, db), target, { revokedAt: Date.now() });
	const key = toApiKey(row, owners.get(row.userId));
	await emitKeyEvent(c, "key.revoked", key);
	return c.json<{ key: ApiKey }>({ key });
});
