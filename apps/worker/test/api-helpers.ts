// Helpers for the API tests: call the Hono app in-process with a chosen
// identity (dev bypass on localhost), seed rows directly, and wait for
// background work to settle. Every successful JSON response read through
// `json()` is also checked against its operation's response schema in
// shared/operations.ts, so the registry (and the docs and OpenAPI generated
// from it) can't drift from what the routes return.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { type ApiKeyConstraints, SCOPES, type Scope } from "#shared/api.ts";
import type { Folder, Role, User, Video, VideoKind } from "#shared/contract.ts";
import { matchOperation } from "../api/enforce.ts";
import { issueKey } from "../api/key-store.ts";
import { toUser } from "../api/mappers.ts";
import { stackHeadStatement } from "../api/video-store.ts";
import { app } from "../app.ts";
import { upsertUser } from "../auth.ts";
import { defaultTeam, ensureDefaultTeam } from "../bootstrap.ts";
import { getDb } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import {
	auditLog,
	comments,
	events,
	idempotencyKeys,
	projects,
	teams,
	transcriptSegments,
	users,
	videoFiles,
	videoLinks,
	videos,
	webhookDeliveries,
	webhooks,
} from "../db/schema.ts";
import { createAuth } from "../signin/better-auth.ts";

export const ADMIN = "tester@example.com"; // DEV_ACCESS_EMAIL; setup() makes it an admin
export const MEMBER = "member@example.com";
export const VIEWER = "viewer@example.com";

export type CallOptions = {
	as?: string;
	method?: string;
	body?: unknown;
	host?: string;
	headers?: Record<string, string>;
	envOverrides?: Partial<Env>;
	/** Skip the response-schema check (for tests of deliberately odd responses). */
	unchecked?: boolean;
};

export async function call(path: string, options: CallOptions = {}): Promise<Response> {
	const { as = ADMIN, method = "GET", body, host = "localhost", headers = {}, envOverrides } = options;
	const ctx = createExecutionContext();
	const res = await app.request(
		`https://${host}${path}`,
		{
			method,
			headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
			body: body === undefined ? undefined : JSON.stringify(body),
		},
		{ ...env, DEV_ACCESS_EMAIL: as, ...envOverrides },
		ctx,
	);
	await waitOnExecutionContext(ctx);
	return res;
}

/** Throws if a 2xx JSON body doesn't match the operation's response schema. */
export function checkResponse(method: string, path: string, status: number, body: unknown): void {
	if (status < 200 || status >= 300) return;
	const match = matchOperation(method, new URL(path, "https://x").pathname);
	if (!match) return;
	const result = match.op.response.safeParse(body);
	if (!result.success) {
		const issue = result.error.issues[0];
		throw new Error(
			`${method} ${path}: response doesn't match ${match.op.id}'s response schema at ${issue?.path.join(".")}: ${issue?.message}\n${JSON.stringify(body).slice(0, 2000)}`,
		);
	}
}

export async function json<T>(path: string, options: CallOptions = {}, expectStatus = 200): Promise<T> {
	const res = await call(path, options);
	const text = await res.text();
	const method = options.method ?? "GET";
	if (res.status !== expectStatus) {
		throw new Error(`${method} ${path}: expected ${expectStatus}, got ${res.status}: ${text}`);
	}
	const parsed = JSON.parse(text) as T;
	if (!options.unchecked) checkResponse(method, path, res.status, parsed);
	return parsed;
}

/** Storage is isolated per test file, not per test: each test starts from empty tables. */
export async function resetTables() {
	await env.DB.batch(
		["trash_rows", "trash_items", "metadata_fields", "transcript_edits"].map((table) =>
			env.DB.prepare(`delete from ${table}`),
		),
	);
	const db = getDb(env);
	await db.batch([
		db.delete(comments),
		db.delete(videoLinks),
		db.delete(videoFiles),
		db.delete(transcriptSegments),
		db.delete(videos),
		db.delete(projects),
		db.delete(teams),
		db.delete(users),
		db.delete(apiKeys),
		db.delete(auditLog),
		db.delete(idempotencyKeys),
		db.delete(events),
		db.delete(webhooks),
		db.delete(webhookDeliveries),
	]);
}

/**
 * Creates the default team plus an admin (ADMIN), a member and a viewer,
 * straight in the database (no route involved). The test env sets
 * ADMIN_EMAILS, so ADMIN is promoted here.
 */
export async function setup() {
	const db = getDb(env);
	await ensureDefaultTeam(db);
	const team = await db
		.select()
		.from(teams)
		.where(eq(teams.slug, defaultTeam(env).slug))
		.get();
	if (!team) throw new Error("no default team");
	const admin = await upsertUser(db, env, ADMIN);
	const member = await upsertUser(db, env, MEMBER);
	const viewer = await upsertUser(db, env, VIEWER);
	await setRole(ADMIN, "admin");
	await setRole(MEMBER, "member");
	await setRole(VIEWER, "viewer");
	return {
		team: { id: team.id, name: team.name, slug: team.slug },
		admin: { ...toUser(admin), role: "admin" as const } satisfies User,
		member: { ...toUser(member), role: "member" as const } satisfies User,
		viewer: { ...toUser(viewer), role: "viewer" as const } satisfies User,
	};
}

export async function setRole(email: string, role: Role) {
	await getDb(env).update(users).set({ role }).where(eq(users.email, email));
}

export async function userId(email: string): Promise<string> {
	const row = await getDb(env).select({ id: users.id }).from(users).where(eq(users.email, email)).get();
	if (!row) throw new Error(`no user ${email}`);
	return row.id;
}

// ---------------------------------------------------------------------------
// Seeding straight into D1 (for tests of one area that need another's rows)

export type SeedKey = Partial<ApiKeyConstraints> & {
	/** Default: every scope (the owner's role still caps them). */
	scopes?: readonly Scope[];
	name?: string;
	expiresInSeconds?: number | null;
	createdByKeyId?: string | null;
};

/**
 * Issues an API key for a user through Better Auth's api-key plugin, as
 * POST /keys does but without its checks. Returns the id and bearer token.
 */
export async function seedApiKey(
	email: string,
	options: SeedKey = {},
): Promise<{ id: string; token: string }> {
	const db = getDb(env);
	const auth = createAuth(env, new Request("https://kinema-api.test/"), db);
	const { row, secret } = await issueKey(auth, {
		userId: await userId(email),
		name: options.name ?? "test",
		scopes: options.scopes ?? SCOPES,
		constraints: {
			folderIds: options.folderIds ?? null,
			videoKinds: options.videoKinds ?? null,
			allowedIps: options.allowedIps ?? null,
			rateLimitPerMinute: options.rateLimitPerMinute ?? null,
		},
		createdByKeyId: options.createdByKeyId ?? null,
		expiresInSeconds: options.expiresInSeconds ?? null,
	});
	return { id: row.id, token: secret };
}

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

export async function seedFolder(
	teamId: string,
	name: string,
	parentId: string | null = null,
): Promise<string> {
	const id = nextId("f");
	const now = Date.now();
	await getDb(env)
		.insert(projects)
		.values({ id, teamId, parentId, name, description: null, createdAt: now, updatedAt: now });
	return id;
}

export type SeedVideo = {
	kind?: VideoKind;
	title?: string;
	stackId?: string;
	versionNumber?: number;
	variant?: string | null;
	picked?: boolean;
	status?: "uploading" | "processing" | "ready" | "failed";
	uploadedBy?: string;
	createdAt?: number;
	durationSeconds?: number | null;
	frameRate?: number | null;
	muxPlaybackId?: string | null;
	muxAssetId?: string | null;
};

/**
 * Inserts a video and its two file rows, then recomputes its stack's head
 * (superseded_by_id) the same way the API does. Returns the id.
 */
export async function seedVideo(folderId: string, options: SeedVideo = {}): Promise<string> {
	const db = getDb(env);
	const id = nextId("v");
	const now = options.createdAt ?? Date.now();
	const uploader =
		options.uploadedBy ?? (await db.select({ id: users.id }).from(users).limit(1).get())?.id ?? "nobody";
	const stackId = options.stackId ?? id;
	await db.insert(videos).values({
		id,
		projectId: folderId,
		kind: options.kind ?? "cut",
		title: options.title ?? "Untitled",
		description: null,
		status: options.status ?? "ready",
		workflowStatus: "review",
		resolutionTier: "1080p",
		versionStackId: stackId,
		versionNumber: options.versionNumber ?? 1,
		variant: options.variant ?? null,
		picked: options.picked ?? false,
		durationSeconds: options.durationSeconds ?? 60,
		frameRate: options.frameRate ?? 24,
		muxPlaybackId: options.muxPlaybackId ?? null,
		muxAssetId: options.muxAssetId ?? null,
		uploadedById: uploader,
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(videoFiles).values([
		{ videoId: id, role: "source", status: "missing", updatedAt: now },
		{ videoId: id, role: "proxy", status: "missing", updatedAt: now },
	]);
	await stackHeadStatement(db, stackId);
	return id;
}

// ---------------------------------------------------------------------------
// Through the API

export async function createFolder(
	name: string,
	parentId: string | null = null,
	as = ADMIN,
): Promise<Folder> {
	const { folder } = await json<{ folder: Folder }>(
		"/api/folders",
		{ method: "POST", as, body: { name, parentId } },
		201,
	);
	return folder;
}

export async function createVideo(
	folderId: string,
	body: { kind?: VideoKind; title?: string; variant?: string } = {},
	as = ADMIN,
): Promise<Video> {
	const { video } = await json<{ video: Video }>(
		"/api/videos",
		{
			method: "POST",
			as,
			body: { folderId, kind: "cut", title: "Untitled", resolutionTier: "1080p", ...body },
		},
		201,
	);
	return video;
}

/** A new version on top of `videoId`'s stack. */
export async function createVersion(
	videoId: string,
	body: { title?: string; variant?: string } = {},
	as = ADMIN,
): Promise<Video> {
	const { video } = await json<{ video: Video }>(
		`/api/videos/${videoId}/versions`,
		{ method: "POST", as, body },
		201,
	);
	return video;
}
