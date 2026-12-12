// Scopes, roles and folder/kind constraints for API keys. Owned by the auth
// workstream; other workstreams (events, webhooks, agent media, MCP) call
// these to decide what a principal may see. Access users and unconstrained
// keys see everything their role allows.
//
// Role -> scopes (a key gets its own scopes intersected with these, so a
// demoted user's keys shrink with them):
// - admin:  every scope.
// - member: every scope except team:write, members:write, audit:read and storage:manage (admin only).
// - viewer: the read scopes, plus what apps/worker/api/access.ts lets a viewer do
//   today: comment and edit/delete their own comments (comments:write,
//   comments:delete) and download files (media:download; the download route
//   has no role check). Not comments:resolve: resolving needs a member
//   (canResolveComment). Not keys:manage or webhooks:manage: a viewer's own
//   keys are managed from the signed-in app, where the no-escalation rule
//   still caps them at these scopes.
//
// Folder rule: a key with `folderIds` sees those folders and everything below
// them. Team-level resources (projectId null) are visible only to keys
// without a folder constraint. Kind rule: a key with `videoKinds` sees only
// videos (and their comments) of those kinds.
import { eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import { type ApiKeyConstraints, READ_SCOPES, SCOPES, type Scope } from "#shared/api.ts";
import type { Role, VideoKind } from "#shared/contract.ts";
import type { Db, UserRow } from "../db/client.ts";
import { projects, users, videos } from "../db/schema.ts";
import { rawRows, type Wave } from "../db/wave.ts";
import type { AppEnv, Principal } from "../http.ts";
import { folderAncestorIdsSql, visibleFoldersSql } from "./folder-scope.ts";
import { type ApiKeyRow, loadKey } from "./key-store.ts";

/**
 * What a read is limited by: a principal's constraints and scopes. Every
 * Principal is one; a prefetch (apps/worker/api/prefetch.ts) plans with an
 * unconstrained one before the key is checked.
 */
export type Viewer = Pick<Principal, "constraints" | "effectiveScopes">;

const ADMIN_ONLY_SCOPES: readonly Scope[] = ["team:write", "members:write", "audit:read", "storage:manage"];
const VIEWER_SCOPES: readonly Scope[] = [
	...READ_SCOPES,
	"comments:write",
	"comments:delete",
	"media:download",
	"views:write",
	"notifications:write",
];

const ROLE_SCOPES: Record<Role, ReadonlySet<Scope>> = {
	admin: new Set(SCOPES),
	member: new Set(SCOPES.filter((s) => !ADMIN_ONLY_SCOPES.includes(s))),
	viewer: new Set(VIEWER_SCOPES),
};

const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2 };

/** Every scope a user with this role may exercise. */
export function roleScopes(role: Role): ReadonlySet<Scope> {
	return ROLE_SCOPES[role];
}

export function roleAtLeast(role: Role, min: Role): boolean {
	return ROLE_RANK[role] >= ROLE_RANK[min];
}

/** Scopes in SCOPES order, for stable output. */
export function sortScopes(scopes: Iterable<string>): Scope[] {
	const set = new Set(scopes);
	return SCOPES.filter((s) => set.has(s));
}

/** The key's stored scopes ∩ what its user's current role allows (all of the role's for Access users). */
export function effectiveScopes(role: Role, keyScopes: readonly string[] | null): ReadonlySet<Scope> {
	const allowed = roleScopes(role);
	if (keyScopes === null) return allowed;
	return new Set(keyScopes.filter((s): s is Scope => allowed.has(s as Scope)));
}

export function keyConstraints(key: ApiKeyRow): ApiKeyConstraints {
	return {
		folderIds: key.folderIds ?? null,
		videoKinds: key.videoKinds ?? null,
		allowedIps: key.allowedIps ?? null,
		rateLimitPerMinute: key.rateLimitPerMinute ?? null,
	};
}

export function buildPrincipal(user: UserRow, key: ApiKeyRow | null): Principal {
	return {
		user,
		key,
		effectiveScopes: effectiveScopes(user.role, key ? key.scopes : null),
		constraints: key ? keyConstraints(key) : null,
	};
}

/** Why a stored key can't be used right now, or null if it can. */
export function keyUnusableReason(key: ApiKeyRow, now = Date.now()): "revoked" | "expired" | null {
	if (key.revokedAt !== null) return "revoked";
	if (key.expiresAt !== null && key.expiresAt <= now) return "expired";
	return null;
}

/** Can the request's principal see this folder (it, or an ancestor, is in the key's folderIds)? */
export async function principalCanSeeProject(c: Context<AppEnv>, projectId: string): Promise<boolean> {
	return principalCanSeeResource(c.var.db, c.var.principal, { projectId, videoKind: null });
}

/** Folder rule plus the key's videoKinds rule. */
export async function principalCanSeeVideo(
	c: Context<AppEnv>,
	video: { projectId: string; kind: VideoKind },
): Promise<boolean> {
	return principalCanSeeResource(c.var.db, c.var.principal, {
		projectId: video.projectId,
		videoKind: video.kind,
	});
}

/** Rebuild a principal outside a request (webhook deliveries, event streams). null if the user or key is gone, revoked or expired. */
export async function loadPrincipal(
	db: Db,
	_env: Env,
	userId: string,
	keyId: string | null,
): Promise<Principal | null> {
	const user = await db.select().from(users).where(eq(users.id, userId)).get();
	if (!user || user.removedAt !== null) return null;
	if (keyId === null) return buildPrincipal(user, null);
	const key = await loadKey(db, keyId);
	if (!key || key.userId !== user.id || keyUnusableReason(key) !== null) return null;
	return buildPrincipal(user, key);
}

/** A folder and its ancestors for membership checks. Empty if the folder doesn't exist. Stops on a cycle. */
export async function projectChain(db: Db, projectId: string): Promise<string[]> {
	const rows = await db.all<{ id: string }>(folderAncestorIdsSql(projectId));
	return rows.map((r) => r.id);
}

/** Same check as principalCanSeeVideo/Project, for a principal outside a request. projectId null = team-level. */
export async function principalCanSeeResource(
	db: Db,
	principal: Principal,
	resource: { projectId: string | null; videoKind: VideoKind | null },
): Promise<boolean> {
	const constraints = principal.constraints;
	if (!constraints) return true;
	if (resource.videoKind && !principalAllowsKind(principal, resource.videoKind)) return false;
	const folderIds = constraints.folderIds;
	if (!folderIds) return true;
	if (resource.projectId === null) return false;
	const chain = await projectChain(db, resource.projectId);
	return chain.some((id) => folderIds.includes(id));
}

/** The same set as visibleFoldersSql, loaded. null when the principal has no folder rule. */
export async function visibleProjectIds(db: Db, principal: Viewer): Promise<Set<string> | null> {
	const subquery = visibleFoldersSql(principal);
	if (!subquery) return null;
	const rows = await db.all<{ id: string }>(subquery);
	return new Set(rows.map((r) => r.id));
}

/**
 * visibleProjectIds as part of a wave: adds its query (when the principal has
 * a folder rule) and returns a getter for the set, valid once the wave ran.
 */
export function visibleProjectIdsIn(wave: Wave, db: Db, principal: Viewer): () => Set<string> | null {
	const subquery = visibleFoldersSql(principal);
	if (!subquery) return () => null;
	const rows = wave.add(rawRows<{ id: string }>(db, subquery, ["id"]));
	return () => new Set(rows().map((r) => r.id));
}

/** The key's videoKinds rule alone. */
export function principalAllowsKind(principal: Viewer, kind: VideoKind): boolean {
	const kinds = principal.constraints?.videoKinds;
	return !kinds || kinds.includes(kind);
}

/** Does the principal have a folder or kind rule that list endpoints must filter by? */
export function principalIsConstrained(principal: Viewer): boolean {
	const constraints = principal.constraints;
	return !!constraints && (constraints.folderIds !== null || constraints.videoKinds !== null);
}

// ---------------------------------------------------------------------------
// SQL filters for lists. Every team-wide list, search, expansion and tree
// applies these, so a folder- or kind-limited key sees the same set
// everywhere (and an `ancestor`/`folder` filter outside its folders simply
// matches nothing).

/** Conditions on `videos` rows: the key's folders (and below) and kinds. Empty when unlimited. */
export function videoVisibilityConditions(principal: Viewer): SQL[] {
	const conditions: SQL[] = [];
	const folders = visibleFoldersSql(principal);
	if (folders) conditions.push(sql`${videos.projectId} in (${folders})`);
	const kinds = principal.constraints?.videoKinds;
	if (kinds) conditions.push(inArray(videos.kind, kinds as VideoKind[]));
	return conditions;
}

/** Condition on `projects` rows: the key's folders and below. null when unlimited. */
export function folderVisibilityCondition(principal: Viewer): SQL | null {
	const folders = visibleFoldersSql(principal);
	return folders ? sql`${projects.id} in (${folders})` : null;
}

/**
 * A breadcrumb path with the folders above the key's own removed, so a
 * folder-limited key never learns the names of folders it can't see.
 */
export function trimPath<T extends { id: string }>(
	path: readonly T[],
	visible: ReadonlySet<string> | null,
): T[] {
	if (!visible) return [...path];
	const first = path.findIndex((crumb) => visible.has(crumb.id));
	return first === -1 ? [] : path.slice(first);
}
