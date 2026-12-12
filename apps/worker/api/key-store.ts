// API keys are Better Auth's api-key plugin (@better-auth/api-key, configured
// in apps/worker/signin/better-auth.ts), in both sign-in modes. The plugin issues
// the secret (`knm_` + 64 random letters), stores only its SHA-256, disables
// (revokes) and expires keys and deletes expired ones. Requests are verified
// by Kinema against the plugin's table and hash (keyLookup, below), not by
// the plugin's verify. This module is Kinema's view of its rows:
//
//   scopes "videos:read"  <-> permissions { videos: ["read"] }
//   the owner (users.id)  <-> referenceId
//   revoked               <-> enabled = false, with metadata.revokedAt (when)
//   hint                  <-> start (the secret's first 12 characters)
//   lastUsedAt            <-> lastRequest
//
// The plugin has no field for folder, kind and IP limits, the per-minute
// rate limit or the key that created a key; those live in its metadata.
//
// Writes go through the plugin, server side (no request headers, so it
// takes `userId` and the server-only fields). Reads go to the table: the
// plugin's list and get endpoints serve only a Better Auth session's own
// keys, and Kinema lists every key for admins, in Access mode, to callers
// using a key, and outside requests (webhook deliveries).
import { defaultKeyHasher, type ApiKey as PluginApiKey } from "@better-auth/api-key";
import { eq } from "drizzle-orm";
import { type ApiKeyConstraints, SCOPES, type Scope } from "#shared/api.ts";
import type { VideoKind } from "#shared/contract.ts";
import type { Db } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import type { KinemaAuth } from "../signin/better-auth.ts";

export const KEY_PREFIX = "knm_";

/**
 * A key from before Better Auth (migration 0014 carried it over):
 * `knm_<keyId>_<secret>`. Its row holds the hash of <secret> alone, so only
 * that part is hashed. New keys have no second underscore.
 */
const LEGACY_TOKEN = /^knm_([0-9A-Za-z]{16})_([0-9A-Za-z]{43})$/;

/** One key, as the rest of the Worker uses it. */
export type ApiKeyRow = {
	id: string;
	name: string;
	hint: string;
	userId: string;
	createdByKeyId: string | null;
	scopes: Scope[];
	folderIds: string[] | null;
	videoKinds: VideoKind[] | null;
	allowedIps: string[] | null;
	rateLimitPerMinute: number | null;
	createdAt: number;
	expiresAt: number | null;
	lastUsedAt: number | null;
	revokedAt: number | null;
};

/** What Kinema keeps in the plugin's metadata. */
type KeyMetadata = ApiKeyConstraints & { createdByKeyId: string | null; revokedAt: number | null };

/** A plugin row, from the plugin (parsed JSON) or straight from the table (JSON text). */
type StoredKey = Pick<PluginApiKey, "id" | "name" | "start" | "referenceId" | "enabled"> & {
	createdAt: Date | string | number;
	updatedAt: Date | string | number;
	expiresAt: Date | string | number | null;
	lastRequest: Date | string | number | null;
	permissions?: string | Record<string, string[]> | null;
	metadata: string | Record<string, unknown> | null;
};

/** ["videos:read", "videos:write"] -> { videos: ["read", "write"] }. */
export function scopesToPermissions(scopes: readonly Scope[]): Record<string, string[]> {
	const permissions: Record<string, string[]> = {};
	for (const scope of scopes) {
		const [area, verb] = scope.split(":") as [string, string];
		permissions[area] = [...(permissions[area] ?? []), verb];
	}
	return permissions;
}

/** The reverse, in SCOPES order; anything that isn't a Kinema scope is dropped. */
export function permissionsToScopes(permissions: Record<string, string[]> | null | undefined): Scope[] {
	const held = new Set<string>();
	for (const [area, verbs] of Object.entries(permissions ?? {})) {
		for (const verb of verbs) held.add(`${area}:${verb}`);
	}
	return SCOPES.filter((scope) => held.has(scope));
}

function parsed<T>(value: string | T | null | undefined): T | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value) as T;
	} catch {
		return null;
	}
}

function ms(value: Date | string | number): number;
function ms(value: Date | string | number | null): number | null;
function ms(value: Date | string | number | null): number | null {
	if (value === null) return null;
	return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

export function toKeyRow(stored: StoredKey): ApiKeyRow {
	const meta = parsed<Partial<KeyMetadata>>(stored.metadata) ?? {};
	return {
		id: stored.id,
		name: stored.name ?? "",
		hint: stored.start ?? "",
		userId: stored.referenceId,
		createdByKeyId: meta.createdByKeyId ?? null,
		scopes: permissionsToScopes(parsed<Record<string, string[]>>(stored.permissions)),
		folderIds: meta.folderIds ?? null,
		videoKinds: meta.videoKinds ?? null,
		allowedIps: meta.allowedIps ?? null,
		rateLimitPerMinute: meta.rateLimitPerMinute ?? null,
		createdAt: ms(stored.createdAt),
		expiresAt: ms(stored.expiresAt),
		lastUsedAt: ms(stored.lastRequest),
		revokedAt: stored.enabled === false ? (meta.revokedAt ?? ms(stored.updatedAt)) : null,
	};
}

function metadataOf(key: Omit<KeyMetadata, "revokedAt"> & { revokedAt?: number | null }): KeyMetadata {
	return {
		createdByKeyId: key.createdByKeyId,
		folderIds: key.folderIds,
		videoKinds: key.videoKinds,
		allowedIps: key.allowedIps,
		rateLimitPerMinute: key.rateLimitPerMinute,
		revokedAt: key.revokedAt ?? null,
	};
}

/**
 * The plugin takes expiry as seconds from now. Rounded down, less a second,
 * so a key given another key's expiry (a child, a rotated key) never outlives
 * it; it can expire up to two seconds earlier.
 */
function expiresIn(expiresAt: number, now: number): number {
	return Math.max(1, Math.floor((expiresAt - now) / 1000) - 1);
}

export type NewKey = {
	userId: string;
	name: string;
	scopes: readonly Scope[];
	constraints: ApiKeyConstraints;
	createdByKeyId: string | null;
	/** Lifetime in seconds, or null for none. */
	expiresInSeconds: number | null;
};

/** Issues a key (the plugin generates and hashes the secret). The secret is returned only here. */
export async function issueKey(auth: KinemaAuth, key: NewKey): Promise<{ row: ApiKeyRow; secret: string }> {
	const created = await auth.api.createApiKey({
		body: {
			userId: key.userId,
			name: key.name,
			expiresIn: key.expiresInSeconds,
			permissions: scopesToPermissions(key.scopes),
			metadata: metadataOf({ ...key.constraints, createdByKeyId: key.createdByKeyId }),
			// Per-key limits are the API_KEY_LIMITER binding (apps/worker/auth.ts).
			rateLimitEnabled: false,
		},
	});
	return { row: toKeyRow(created), secret: created.key };
}

/** Seconds until `expiresAt` for issueKey, for a key that must not outlive another. */
export function secondsUntil(expiresAt: number | null, now = Date.now()): number | null {
	return expiresAt === null ? null : expiresIn(expiresAt, now);
}

export type KeyChanges = {
	name?: string;
	scopes?: readonly Scope[];
	constraints?: ApiKeyConstraints;
	expiresAt?: number | null;
	/** Revoke: the plugin disables the key; the time is kept in metadata. */
	revokedAt?: number;
};

/** Updates a key through the plugin; returns it as it is afterwards. */
export async function updateKey(auth: KinemaAuth, key: ApiKeyRow, changes: KeyChanges): Promise<ApiKeyRow> {
	const constraints = changes.constraints ?? {
		folderIds: key.folderIds,
		videoKinds: key.videoKinds,
		allowedIps: key.allowedIps,
		rateLimitPerMinute: key.rateLimitPerMinute,
	};
	const now = Date.now();
	const updated = await auth.api.updateApiKey({
		body: {
			keyId: key.id,
			userId: key.userId,
			...(changes.name !== undefined ? { name: changes.name } : {}),
			...(changes.scopes !== undefined ? { permissions: scopesToPermissions(changes.scopes) } : {}),
			...(changes.expiresAt !== undefined
				? { expiresIn: changes.expiresAt === null ? null : expiresIn(changes.expiresAt, now) }
				: {}),
			...(changes.revokedAt !== undefined ? { enabled: false } : {}),
			metadata: metadataOf({
				...constraints,
				createdByKeyId: key.createdByKeyId,
				revokedAt: changes.revokedAt ?? key.revokedAt,
			}),
		},
	});
	return toKeyRow(updated);
}

/**
 * What a bearer token is looked up by: the plugin's own hash of the key (its
 * exported defaultKeyHasher, as its verify uses), and for an old-format token
 * the key id it must belong to. Null for a token that isn't a Kinema key.
 *
 * Kinema doesn't call the plugin's verifyApiKey on requests: it reads the key
 * and then awaits two writes (lastRequest, updatedAt) on every call, and its
 * deferUpdates option covers only secondary storage. On prod that took key
 * auth from 20 to 120 ms and from 1 D1 trip to 3. apps/worker/auth.ts reads the row
 * by this hash in the same query as
 * the user and the team, checks it (enabled, expiry, legacy id) itself, and
 * records lastRequest in the background, at most once a minute.
 */
export async function keyLookup(token: string): Promise<{ hash: string; legacyId: string | null } | null> {
	if (!token.startsWith(KEY_PREFIX)) return null;
	const legacy = LEGACY_TOKEN.exec(token);
	return { hash: await defaultKeyHasher(legacy?.[2] ?? token), legacyId: legacy?.[1] ?? null };
}

/** One key by id, straight from the table (no use recorded), or null. */
export async function loadKey(db: Db, id: string): Promise<ApiKeyRow | null> {
	const row = await db.select().from(apiKeys).where(eq(apiKeys.id, id)).get();
	return row ? toKeyRow(row) : null;
}
