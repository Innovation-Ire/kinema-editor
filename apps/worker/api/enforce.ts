// Scope, role and constraint enforcement for API-key requests, driven only by
// the registry (shared/operations.ts): `scope`, `bodyScopes`, `minRole`,
// `access` and `bodyRules`. Access users skip it (their handlers check
// roles). Adding or moving an endpoint needs only a registry entry.
//
// Rules, in order:
// 1. The route must be in OPERATIONS (matched here by method and path, not by
//    Hono's router); anything else is 403 insufficient_scope (fail closed).
// 2. The key must hold the operation's scope (or the `bodyScopes` scopes for
//    what the body does) after intersecting with its user's role: 403
//    insufficient_scope naming the scope. `scope: null` operations (whoami,
//    batch) need none. The user must meet `minRole`: 403 forbidden.
// 3. Folder and kind constraints. A key can never tell "doesn't exist" from
//    "outside my constraints":
//    - every PATH parameter that names a resource (PATH_RESOLVERS) is
//      checked, and one outside the key's folders or kinds gets the same 404
//      as a missing one;
//    - a resource named in the BODY (`bodyRules`: a move destination, a
//      parent folder, linked clips, the video a comment goes on) that is
//      outside, or missing, gets 403 outside_key_constraints, as does a video
//      kind the key can't use;
//    - `access: "refused"` operations are refused with 403
//      outside_key_constraints; "filtered" ones filter in their handlers.
import { eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Scope } from "#shared/api.ts";
import type { VideoKind } from "#shared/contract.ts";
import { OPERATIONS, type Operation } from "#shared/operations.ts";
import type { Db } from "../db/client.ts";
import { commentAttachments } from "../db/schema/attachments.ts";
import { videoShots } from "../db/schema/media-index.ts";
import { collections, selects, stringouts } from "../db/schema/selects.ts";
import { clips, storageJobs } from "../db/schema/storage.ts";
import { comments, videoFiles, videos } from "../db/schema.ts";
import { type AppEnv, apiError, type Principal } from "../http.ts";
import { chunk } from "./access.ts";
import {
	principalAllowsKind,
	principalCanSeeResource,
	principalIsConstrained,
	roleAtLeast,
} from "./key-scope.ts";

/** projectId null: a team-level resource (only keys without a folder limit see it). */
type Placement = { projectId: string | null; videoKind: VideoKind | null };

async function videoPlacement(db: Db, id: string): Promise<Placement | null> {
	const row = await db
		.select({ projectId: videos.projectId, videoKind: videos.kind })
		.from(videos)
		.where(eq(videos.id, id))
		.get();
	return row ?? null;
}

async function commentPlacement(db: Db, id: string): Promise<Placement | null> {
	const row = await db
		.select({ projectId: videos.projectId, videoKind: videos.kind })
		.from(comments)
		.innerJoin(videos, eq(videos.id, comments.videoId))
		.where(eq(comments.id, id))
		.get();
	return row ?? null;
}

/** Path parameters that name a resource, how to find its folder and kind, and the 404 message. */
export const PATH_RESOLVERS: Record<
	string,
	{ notFound: string; resolve: (db: Db, id: string) => Promise<Placement | null> }
> = {
	folderId: {
		notFound: "Folder not found.",
		resolve: async (_db, id) => ({ projectId: id, videoKind: null }),
	},
	videoId: { notFound: "Video not found.", resolve: videoPlacement },
	otherId: { notFound: "Video not found.", resolve: videoPlacement },
	commentId: { notFound: "Comment not found.", resolve: commentPlacement },
	attachmentId: {
		notFound: "Attachment not found.",
		resolve: async (db, id) => {
			const row = await db
				.select({ projectId: videos.projectId, videoKind: videos.kind })
				.from(commentAttachments)
				.innerJoin(videos, eq(videos.id, commentAttachments.videoId))
				.where(eq(commentAttachments.id, id))
				.get();
			return row ?? null;
		},
	},
	shotId: {
		notFound: "Shot not found.",
		resolve: async (db, id) => {
			const row = await db
				.select({ projectId: videos.projectId, videoKind: videos.kind })
				.from(videoShots)
				.innerJoin(videos, eq(videos.id, videoShots.videoId))
				.where(eq(videoShots.id, id))
				.get();
			return row ?? null;
		},
	},
	selectId: {
		notFound: "Select not found.",
		resolve: async (db, id) => {
			const row = await db
				.select({ projectId: videos.projectId, videoKind: videos.kind })
				.from(selects)
				.innerJoin(videos, eq(videos.id, selects.videoId))
				.where(eq(selects.id, id))
				.get();
			return row ?? null;
		},
	},
	stringoutId: {
		notFound: "Stringout not found.",
		resolve: async (db, id) => {
			const row = await db
				.select({ projectId: stringouts.projectId })
				.from(stringouts)
				.where(eq(stringouts.id, id))
				.get();
			return row ? { projectId: row.projectId, videoKind: null } : null;
		},
	},
	collectionId: {
		notFound: "Collection not found.",
		resolve: async (db, id) => {
			const row = await db
				.select({ projectId: collections.projectId })
				.from(collections)
				.where(eq(collections.id, id))
				.get();
			return row ? { projectId: row.projectId, videoKind: null } : null;
		},
	},
	storageJobId: {
		notFound: "Storage job not found.",
		resolve: async (db, id) => {
			const row = await db
				.select({ projectId: videos.projectId, videoKind: videos.kind })
				.from(storageJobs)
				.innerJoin(videos, eq(videos.id, storageJobs.videoId))
				.where(eq(storageJobs.id, id))
				.get();
			return row ?? null;
		},
	},
	clipId: {
		notFound: "Clip not found.",
		resolve: async (db, id) => {
			const row = await db
				.select({ projectId: videos.projectId, videoKind: videos.kind })
				.from(clips)
				.innerJoin(videos, eq(videos.id, clips.videoId))
				.where(eq(clips.id, id))
				.get();
			return row ?? null;
		},
	},
	uploadId: {
		notFound: "Upload not found.",
		resolve: async (db, id) => {
			const row = await db
				.select({ projectId: videos.projectId, videoKind: videos.kind })
				.from(videoFiles)
				.innerJoin(videos, eq(videos.id, videoFiles.videoId))
				.where(eq(videoFiles.uploadId, id))
				.get();
			return row ?? null;
		},
	},
};

// ---------------------------------------------------------------------------
// Matching

type Compiled = { op: Operation; segments: string[]; literals: number };

const COMPILED: Compiled[] = (OPERATIONS as readonly Operation[])
	.map((op) => {
		const segments = op.path.split("/").slice(1);
		return { op, segments, literals: segments.filter((s) => !s.startsWith(":")).length };
	})
	// A literal segment beats a parameter in the same position.
	.sort((a, b) => b.literals - a.literals);

export type OperationMatch = { op: Operation; params: Record<string, string> };

function decodeSegment(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
}

/** The operation for an /api request, by method and path. null when none matches. */
export function matchOperation(method: string, path: string): OperationMatch | null {
	if (!path.startsWith("/api/")) return null;
	const wanted = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
	const parts = path.slice("/api".length).split("/").slice(1);
	for (const { op, segments } of COMPILED) {
		if (op.method !== wanted || segments.length !== parts.length) continue;
		const params: Record<string, string> = {};
		let ok = true;
		for (let i = 0; i < segments.length && ok; i++) {
			const segment = segments[i] ?? "";
			const part = parts[i] ?? "";
			if (segment.startsWith(":")) {
				const decoded = decodeSegment(part);
				if (!decoded) ok = false;
				else params[segment.slice(1)] = decoded;
			} else if (segment !== part) {
				ok = false;
			}
		}
		if (ok) return { op, params };
	}
	return null;
}

// ---------------------------------------------------------------------------
// Body access

/** The JSON body as an object, or null when it isn't one (the handler then answers 400/415). */
async function jsonObject(c: Context<AppEnv>): Promise<Record<string, unknown> | null> {
	try {
		const body: unknown = await c.req.json();
		return body && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/**
 * Values at a dotted path; `*` walks every element of an array. Returns
 * `present: false` when the path doesn't reach a value.
 */
export function valuesAt(body: unknown, path: string): { present: boolean; values: unknown[] } {
	let current: unknown[] = [body];
	let present = true;
	for (const part of path.split(".")) {
		const next: unknown[] = [];
		for (const value of current) {
			if (part === "*") {
				if (Array.isArray(value)) next.push(...value);
			} else if (value && typeof value === "object" && !Array.isArray(value) && part in value) {
				next.push((value as Record<string, unknown>)[part]);
			}
		}
		if (next.length === 0 && part !== "*") present = false;
		current = next;
	}
	return { present: present && current.length > 0, values: current };
}

async function requiredScopes(c: Context<AppEnv>, op: Operation): Promise<Scope[]> {
	if (op.scope === null) return [];
	const byField = op.bodyScopes;
	if (!byField) return [op.scope];
	const body = await jsonObject(c);
	const needed = body ? Object.entries(byField).filter(([field]) => body[field] !== undefined) : [];
	return needed.length > 0 ? [...new Set(needed.map(([, scope]) => scope))] : [op.scope];
}

function outside(message: string): never {
	apiError(403, "outside_key_constraints", message);
}

async function canSee(db: Db, principal: Principal, placement: Placement | null): Promise<boolean> {
	return placement !== null && (await principalCanSeeResource(db, principal, placement));
}

async function checkPath(c: Context<AppEnv>, op: Operation, params: Record<string, string>): Promise<void> {
	const { db, principal } = c.var;
	for (const [name, id] of Object.entries(params)) {
		const resolver = PATH_RESOLVERS[name];
		if (resolver && !(await canSee(db, principal, await resolver.resolve(db, id)))) {
			apiError(404, "not_found", resolver.notFound);
		}
	}
	if (op.access === "refused") {
		outside(
			"This API key is limited to some folders or video kinds, so it can't use this team-wide endpoint.",
		);
	}
}

const strings = (values: unknown[]) =>
	values.flatMap((v) => (Array.isArray(v) ? v : [v])).filter((v): v is string => typeof v === "string");

async function checkPlacements(
	c: Context<AppEnv>,
	ids: string[],
	load: (db: Db, part: string[]) => Promise<Placement[]>,
	action: string,
): Promise<void> {
	const wanted = [...new Set(ids)];
	if (wanted.length === 0) return;
	const { db, principal } = c.var;
	const rows: Placement[] = [];
	for (const part of chunk(wanted)) rows.push(...(await load(db, part)));
	const visible = await Promise.all(rows.map((row) => canSee(db, principal, row)));
	if (rows.length !== wanted.length || visible.some((ok) => !ok)) {
		outside(`This API key can't ${action} outside its folders or video kinds.`);
	}
}

async function checkBody(c: Context<AppEnv>, op: Operation): Promise<void> {
	const rule = op.bodyRules;
	if (!rule) return;
	const body = await jsonObject(c);
	if (!body) return;
	const { db, principal } = c.var;

	if (rule.kind) {
		for (const kind of valuesAt(body, rule.kind).values) {
			if ((kind === "cut" || kind === "raw") && !principalAllowsKind(principal, kind)) {
				outside(`This API key can't use ${kind === "raw" ? "raw clips" : "cuts"}.`);
			}
		}
	}
	for (const { field, absentIsTopLevel, action } of rule.folders ?? []) {
		const { present, values } = valuesAt(body, field);
		if (!present && !absentIsTopLevel) continue;
		const list = present ? values : [null];
		for (const value of list) {
			if (value === undefined || value === null) {
				if (principal.constraints?.folderIds) {
					outside(`This API key is limited to some folders, so it can't ${action} at the top level.`);
				}
				continue;
			}
			if (typeof value !== "string") continue; // the handler rejects the shape
			if (!(await canSee(db, principal, { projectId: value, videoKind: null }))) {
				outside(`This API key can't ${action} outside its folders.`);
			}
		}
	}
	for (const { field, action } of rule.videos ?? []) {
		await checkPlacements(
			c,
			strings(valuesAt(body, field).values),
			(db, part) =>
				db
					.select({ projectId: videos.projectId, videoKind: videos.kind })
					.from(videos)
					.where(inArray(videos.id, part)),
			action,
		);
	}
	for (const { field, action } of rule.comments ?? []) {
		await checkPlacements(
			c,
			strings(valuesAt(body, field).values),
			(db, part) =>
				db
					.select({ projectId: videos.projectId, videoKind: videos.kind })
					.from(comments)
					.innerJoin(videos, eq(videos.id, comments.videoId))
					.where(inArray(comments.id, part)),
			action,
		);
	}
}

/** /api/* middleware: runs after authentication, before the routers. */
export const enforceApiKey = createMiddleware<AppEnv>(async (c, next) => {
	const principal = c.var.principal;
	if (!principal.key) {
		await next();
		return;
	}
	const match = matchOperation(c.req.method, c.req.path);
	if (!match) apiError(403, "insufficient_scope", "API keys can't use this endpoint.");
	const { op, params } = match;

	const missing = (await requiredScopes(c, op)).filter((s) => !principal.effectiveScopes.has(s));
	if (missing.length > 0) {
		const held = missing.some((s) => principal.key?.scopes.includes(s));
		const suffix = held ? " (its user's current role doesn't allow it)" : "";
		apiError(403, "insufficient_scope", `This API key needs the ${missing.join(", ")} scope${suffix}.`, {
			details: { missingScopes: missing },
		});
	}
	if (op.minRole && !roleAtLeast(principal.user.role, op.minRole)) {
		apiError(
			403,
			"forbidden",
			`This API key's user must be ${op.minRole === "admin" ? "an admin" : "a member"}.`,
		);
	}

	if (principalIsConstrained(principal)) {
		await checkPath(c, op, params);
		await checkBody(c, op);
	}
	await next();
});
