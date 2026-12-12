// Permission checks and row loaders shared by every router in apps/worker/api.
//
// Roles are global (every user can see every team):
// - viewer: read and comment
// - member: everything except member management
// - admin:  everything

import { eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Context } from "hono";
import type { z } from "zod";
import type { CommentRow, Db, ProjectRow, TeamRow, UserRow, VideoRow } from "../db/client.ts";
import { comments, projects, teams, videos } from "../db/schema.ts";
import { type AppEnv, apiError } from "../http.ts";

// ---------------------------------------------------------------------------
// Roles

export function isAdmin(user: UserRow): boolean {
	return user.role === "admin";
}

/** Members and admins may create, edit, move and delete projects and videos. */
export function canWrite(user: UserRow): boolean {
	return user.role === "admin" || user.role === "member";
}

/** Everyone, viewers included, may comment. */
export function canComment(_user: UserRow): boolean {
	return true;
}

/** Comment text may be edited, and the comment deleted, by its author or an admin. */
export function canEditComment(user: UserRow, comment: CommentRow): boolean {
	return comment.authorId === user.id || isAdmin(user);
}

/** Resolving is a review action: members and admins only. */
export function canResolveComment(user: UserRow): boolean {
	return canWrite(user);
}

export function requireWrite(user: UserRow): void {
	if (!canWrite(user)) apiError(403, "forbidden", "Viewers can't make changes.");
}

export function requireAdmin(user: UserRow): void {
	if (!isAdmin(user)) apiError(403, "forbidden", "Only admins can do this.");
}

export function requireComment(user: UserRow): void {
	if (!canComment(user)) apiError(403, "forbidden", "You can't comment.");
}

// ---------------------------------------------------------------------------
// Loaders that 404 when the row is missing

export async function getTeamOr404(db: Db, teamId: string): Promise<TeamRow> {
	const team = await db.select().from(teams).where(eq(teams.id, teamId)).get();
	if (!team) apiError(404, "not_found", "Team not found.");
	return team;
}

export async function getProjectOr404(db: Db, projectId: string): Promise<ProjectRow> {
	const project = await db.select().from(projects).where(eq(projects.id, projectId)).get();
	if (!project) apiError(404, "not_found", "Project not found.");
	return project;
}

export async function getVideoOr404(db: Db, videoId: string): Promise<VideoRow> {
	const video = await db.select().from(videos).where(eq(videos.id, videoId)).get();
	if (!video) apiError(404, "not_found", "Video not found.");
	return video;
}

export async function getCommentOr404(db: Db, commentId: string): Promise<CommentRow> {
	const comment = await db.select().from(comments).where(eq(comments.id, commentId)).get();
	if (!comment) apiError(404, "not_found", "Comment not found.");
	return comment;
}

// ---------------------------------------------------------------------------
// Request helpers

/**
 * Parse a JSON body with a contract schema; 415 unless the request says it is
 * JSON (a cross-site form or `no-cors` fetch can't send that type without a
 * preflight), 400 on invalid JSON or shape.
 */
export async function parseBody<S extends z.ZodType>(c: Context<AppEnv>, schema: S): Promise<z.output<S>> {
	const contentType = (c.req.header("content-type") ?? "").trim().toLowerCase();
	if (!contentType.startsWith("application/json")) {
		apiError(415, "unsupported_media_type", "The request body must be sent as application/json.");
	}
	let raw: unknown;
	try {
		raw = await c.req.json();
	} catch {
		apiError(400, "invalid_json", "The request body must be JSON.");
	}
	const result = schema.safeParse(raw);
	if (!result.success) {
		const issue = result.error.issues[0];
		const where = issue && issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
		apiError(400, "invalid_body", `${where}${issue?.message ?? "Invalid request body."}`);
	}
	return result.data;
}

/** Run work after the response (realtime signals, external cleanup). Never throws. */
export function afterResponse(c: Context<AppEnv>, work: Promise<unknown>): void {
	const guarded = work.catch((error: unknown) => console.error("background work failed", error));
	try {
		c.executionCtx.waitUntil(guarded);
	} catch {
		// No ExecutionContext (e.g. app.request in a test): the promise still runs.
	}
}

/** `db.batch` with a dynamic statement list. No-op when empty. */
export async function runBatch(db: Db, statements: BatchItem<"sqlite">[]): Promise<void> {
	const [first, ...rest] = statements;
	if (!first) return;
	await db.batch([first, ...rest]);
}

/** D1 allows 100 bound parameters per statement; keep `IN (...)` lists below that. */
export function chunk<T>(items: readonly T[], size = 90): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}
