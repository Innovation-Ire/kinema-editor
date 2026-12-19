import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { type ErrorHandler, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { bulkUpdateVideosBody, reorderVersionsBody, updateVideoBody } from "#shared/contract.ts";
import { parseBody, requireWrite } from "../../../worker/api/access.ts";
import { commentsRoutes } from "../../../worker/api/comments.ts";
import { bindConformDownloads, conformRoutes } from "../../../worker/api/conform.ts";
import { foldersRoutes } from "../../../worker/api/folders.ts";
import { buildPrincipal } from "../../../worker/api/key-scope.ts";
import { linksRoutes } from "../../../worker/api/links.ts";
import { metadataRoutes } from "../../../worker/api/metadata.ts";
import { searchRoutes } from "../../../worker/api/search.ts";
import { selectsRoutes } from "../../../worker/api/selects.ts";
import { socialRoutes } from "../../../worker/api/social.ts";
import { stringoutsRoutes } from "../../../worker/api/stringouts.ts";
import { teamRoutes } from "../../../worker/api/teams.ts";
import { versionsRoutes } from "../../../worker/api/versions.ts";
import { videoTimelineRoutes } from "../../../worker/api/video-timeline.ts";
import { videosRoutes } from "../../../worker/api/videos.ts";
import { whoamiRoutes } from "../../../worker/api/whoami.ts";
import { getDb } from "../../../worker/db/client.ts";
import { users } from "../../../worker/db/schema.ts";
import type { AppEnv } from "../../../worker/http.ts";
import { errorBody, isErrorCode } from "../../../worker/http.ts";
import type { Pool, Queryable } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import type { AuthenticatedSession, SessionService } from "../security/sessions.ts";
import { bindAttachmentStorage, receiveAttachment } from "./attachment-storage.ts";
import { attachmentsRoutes } from "./attachments.ts";
import { LegacyDatabase } from "./database.ts";
import { legacyEvents } from "./events.ts";
import { legacyMemberRoutes } from "./members.ts";
import { PostgresObjectStore } from "./objects.ts";
import { UnsupportedLegacySql } from "./sql.ts";
import { legacyTrashRoutes } from "./trash.ts";

export type LegacyMedia = {
	/** Must enforce the same session/project authorization as the editor media routes. */
	playback(session: AuthenticatedSession, videoId: string, request: Request): Promise<Response>;
	thumbnail?(session: AuthenticatedSession, videoId: string, request: Request): Promise<Response>;
	download?(
		session: AuthenticatedSession,
		videoId: string,
		role: string,
		request: Request,
	): Promise<Response>;
};
export type LegacyOptions = {
	pool: Pool;
	sessions: SessionService;
	media?: LegacyMedia;
	config?: { origin?: string; dataDir?: string };
	objects?: PostgresObjectStore;
};
const disabled = (c: import("hono").Context<AppEnv>) =>
	c.json(
		{
			error: {
				code: "standalone_unsupported",
				message: "This cloud or desktop-only operation is disabled on the standalone host.",
			},
		},
		501,
	);

/** Enrich only comments already authorized by the existing review handlers. */
export async function mapAgentComments(db: Queryable, value: unknown): Promise<boolean> {
	const comments: Record<string, unknown>[] = [];
	const visit = (item: unknown) => {
		if (!item || typeof item !== "object") return;
		if (Array.isArray(item)) {
			for (const entry of item) visit(entry);
			return;
		}
		const row = item as Record<string, unknown>;
		const author = row.author as { id?: unknown } | undefined;
		if (
			author?.id === "kinema-agent" &&
			typeof row.id === "string" &&
			typeof row.videoId === "string" &&
			typeof row.text === "string" &&
			"parentId" in row
		)
			comments.push(row);
		for (const entry of Object.values(row)) visit(entry);
	};
	visit(value);
	if (!comments.length) return false;
	const jobs = (
		await db.query(
			`SELECT c.id,c.video_id,j.id AS job_id FROM comments c
   JOIN host_replies r ON r.comment_id=c.id
   JOIN host_requests q ON q.id=r.request_id
   JOIN host_jobs j ON j.request_id=q.id
   JOIN videos v ON v.id=c.video_id AND v.project_id=q.project_id
   WHERE c.id=ANY($1::text[]) AND c.author_id='kinema-agent'`,
			[[...new Set(comments.map((comment) => comment.id))]],
		)
	).rows;
	const byId = new Map(jobs.map((job) => [job.id, job]));
	let changed = false;
	for (const comment of comments) {
		const job = byId.get(comment.id);
		if (!job || job.video_id !== comment.videoId) continue;
		comment.agentJobId = job.job_id;
		changed = true;
	}
	return changed;
}

/** Mount at /; the existing handlers retain their /api paths and contracts. */
export function createLegacyService(options: LegacyOptions) {
	const { pool, sessions } = options;
	const objects =
		options.objects ??
		(options.config?.dataDir
			? new PostgresObjectStore(pool, join(options.config.dataDir, "legacy-objects"))
			: undefined);
	let ready: Promise<void> | undefined;
	const app = new Hono<AppEnv>();
	const authenticated = new WeakMap<Request, AuthenticatedSession>();
	const streams = new Map<string, number>();
	if (options.config?.origin && options.config.origin !== sessions.origin)
		throw new Error("Legacy and editor origins must match");
	const onError: ErrorHandler<AppEnv> = (error, c) => {
		if (error instanceof HostError)
			return c.json(
				{ error: { code: error.code, message: error.message } },
				error.status as ContentfulStatusCode,
			);
		let cause: unknown = error;
		for (let depth = 0; depth < 5 && cause instanceof Error; depth++, cause = cause.cause) {
			if (cause instanceof UnsupportedLegacySql)
				return c.json(
					{
						error: {
							code: "standalone_unsupported",
							message: "This query is not supported on the standalone host.",
						},
					},
					501,
				);
		}
		if (error && "code" in error && error.code === "23503")
			return c.json(
				{ error: { code: "referenced_media", message: "This item is retained by host history." } },
				409,
			);
		if (error instanceof HTTPException) {
			const cause = error.cause as { code?: unknown } | undefined;
			return c.json(
				errorBody(c, isErrorCode(cause?.code) ? cause.code : "internal", error.message),
				error.status as ContentfulStatusCode,
			);
		}
		console.error("legacy request failed", c.var.requestId, error);
		return c.json({ error: { code: "internal", message: "Review request failed." } }, 500);
	};
	app.onError(onError);
	app.use("*", async (c) => {
		c.set("requestId", randomUUID());
		for (const [key, value] of Object.entries(sessions.securityHeaders())) c.header(key, value);
		// A cloud bearer key or spoofed Access header is never a host identity.
		const session = await sessions.authenticate(c.req.raw);
		const upload = /^\/api\/attachments\/upload\/([a-zA-Z0-9_-]{43})$/.exec(c.req.path);
		if (!(upload && c.req.method === "PUT") && !["GET", "HEAD", "OPTIONS"].includes(c.req.method))
			sessions.assertCsrf(c.req.raw, session);
		await sessions.rateLimit(`legacy:${session.id}`, 600, 60);
		const owner = await pool.query("SELECT user_id FROM host_owner WHERE user_id=$1", [session.userId]);
		if (!owner.rows.length)
			throw new HostError("forbidden", "Standalone review is restricted to the host owner", 403);
		if (objects) {
			ready ??= objects.initialize();
			await ready;
		}
		if (upload && c.req.method === "PUT") {
			if (!objects) return disabled(c);
			c.res = await receiveAttachment(objects, session, c.req.raw, upload[1]!, sessions.origin);
			return;
		}
		const content = /^\/api\/attachments\/([^/]+)\/content$/.exec(c.req.path);
		if (content && ["GET", "HEAD"].includes(c.req.method)) {
			if (!objects) return disabled(c);
			const row = (
				await pool.query(
					"SELECT a.* FROM comment_attachments a JOIN videos v ON v.id=a.video_id WHERE a.id=$1 AND a.status='ready' AND (a.comment_id IS NULL OR EXISTS(SELECT 1 FROM comments WHERE id=a.comment_id))",
					[decodeURIComponent(content[1]!)],
				)
			).rows[0];
			if (!row || (!row.comment_id && row.uploader_id !== session.userId))
				throw new HostError("not_found", "Attachment not found", 404);
			c.res = await objects.serve(
				String(row.key),
				c.req.raw,
				c.req.query("download") === "1" ? String(row.filename) : undefined,
			);
			return;
		}

		if (c.req.method === "GET" && ["/api/events", "/api/events/stream"].includes(c.req.path)) {
			c.res = await legacyEvents(pool, sessions, c.req.raw, streams, session.id);
			return;
		}
		const mediaMatch = /^\/api\/videos\/([^/]+)\/(playback|thumbnail|files\/([^/]+)\/download)$/.exec(
			c.req.path,
		);
		if (c.req.method === "GET" && mediaMatch) {
			const id = decodeURIComponent(mediaMatch[1]!);
			const media = options.media;
			if (mediaMatch[2] === "playback" && media) c.res = await media.playback(session, id, c.req.raw);
			else if (mediaMatch[2] === "thumbnail" && media?.thumbnail)
				c.res = await media.thumbnail(session, id, c.req.raw);
			else if (mediaMatch[3] && media?.download)
				c.res = await media.download(session, id, decodeURIComponent(mediaMatch[3]), c.req.raw);
			else c.res = disabled(c);
			return;
		}
		authenticated.set(c.req.raw, session);
		const client = await pool.connect();
		const background: Promise<unknown>[] = [];
		let committed = false;
		try {
			await client.query("BEGIN");
			// Serialize legacy writes, and share the renderer stack lock for version allocation.
			if (!["GET", "HEAD"].includes(c.req.method)) {
				await client.query("SELECT pg_advisory_xact_lock(1381191254)");
				const videoId = /^\/api\/videos\/([^/]+)/.exec(c.req.path)?.[1];
				if (videoId) {
					const row = (
						await client.query("SELECT version_stack_id FROM videos WHERE id=$1", [
							decodeURIComponent(videoId),
						])
					).rows[0];
					if (row)
						await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [
							row.version_stack_id,
						]);
				}
			}
			const database = new LegacyDatabase(pool, client);
			const signal = {
				getByName: () => ({
					signal: async () => {
						/* Durable domain events are polled below. */
					},
				}),
			};
			c.env = {
				DB: database,
				APP_ORIGIN: sessions.origin,
				API_ORIGIN: sessions.origin,
				VIDEO_ROOM: signal,
				TEAM_ROOM: signal,
			} as unknown as Env;
			bindConformDownloads(c.env, async (videoId, role) => {
				if (role !== "source" || !options.media?.download) return null;
				const local = (
					await client.query(
						"SELECT 1 FROM host_media WHERE video_id=$1 UNION ALL SELECT 1 FROM host_publications WHERE video_id=$1 LIMIT 1",
						[videoId],
					)
				).rows.length;
				return local
					? `${sessions.origin}/api/videos/${encodeURIComponent(videoId)}/files/source/download`
					: null;
			});
			if (objects)
				bindAttachmentStorage(c.env, { store: objects, db: client, session, origin: sessions.origin });
			// The child router receives a real ExecutionContext; await side effects before releasing its transaction.
			let response = await routes.fetch(c.req.raw, c.env, {
				waitUntil: (work: Promise<unknown>) => {
					background.push(work);
				},
				passThroughOnException: () => {},
			} as ExecutionContext);
			await Promise.all(background);
			if (
				response.ok &&
				/^\/api\/(comments|videos|search)(?:\/|$)/.test(c.req.path) &&
				response.headers.get("content-type")?.includes("application/json")
			) {
				const body: unknown = await response.clone().json();
				if (await mapAgentComments(client, body)) {
					const headers = new Headers(response.headers);
					headers.delete("content-length");
					response = new Response(JSON.stringify(body), { status: response.status, headers });
				}
			}
			if (response.status >= 400) await client.query("ROLLBACK");
			else {
				await client.query("SELECT 1");
				await client.query("COMMIT");
				committed = true;
			}
			c.res = response;
		} catch (error) {
			if (!committed) await client.query("ROLLBACK");
			throw error;
		} finally {
			authenticated.delete(c.req.raw);
			client.release();
		}
	});
	const routes = new Hono<AppEnv>();
	routes.onError(onError);
	// Request context is established from the host's device session, never Worker auth.
	routes.use("*", async (c, next) => {
		c.set("requestId", randomUUID());
		const session = authenticated.get(c.req.raw);
		if (!session) throw new HostError("unauthenticated", "Sign in to this host", 401);
		const db = getDb(c.env);
		const user = await db.select().from(users).where(eq(users.id, session.userId)).get();
		if (!user || user.removedAt !== null) throw new HostError("unauthenticated", "User not found", 401);
		c.set("db", db);
		c.set("user", user);
		c.set("principal", { ...buildPrincipal(user, null), viaSession: true });
		c.set("sessionId", session.id);
		await next();
	});
	routes.use("/api/videos/*", async (c, next) => {
		const single = /^\/api\/videos\/([^/]+)$/.exec(c.req.path);
		const reorder = /^\/api\/videos\/([^/]+)\/versions$/.exec(c.req.path);
		const bulk = c.req.method === "POST" && c.req.path === "/api/videos/bulk-update";
		if (!bulk && !(c.req.method === "PATCH" && (single || reorder))) return next();
		requireWrite(c.var.user);
		let ids: string[], folderId: string | undefined;
		if (bulk) {
			const body = await parseBody(c, bulkUpdateVideosBody);
			ids = body.ids;
			folderId = body.patch.folderId;
		} else if (reorder) {
			await parseBody(c, reorderVersionsBody);
			ids = [decodeURIComponent(reorder[1]!)];
		} else {
			const body = await parseBody(c, updateVideoBody);
			ids = [decodeURIComponent(single![1]!)];
			folderId = body.folderId;
		}
		if (!reorder && folderId === undefined) return next();
		const db = (c.env.DB as unknown as LegacyDatabase).connection;
		const stacks = (
			await db.query(
				"SELECT DISTINCT version_stack_id FROM videos WHERE id=ANY($1::text[]) ORDER BY version_stack_id",
				[ids],
			)
		).rows;
		for (const stack of stacks)
			await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [stack.version_stack_id]);
		const protectedRows = (
			await db.query(
				`SELECT v.id FROM videos v WHERE v.version_stack_id=ANY($1::text[]) AND ($2::text IS NULL OR v.project_id<>$2) AND (
   EXISTS(SELECT 1 FROM host_sequences s WHERE s.stack_id=v.version_stack_id)
   OR EXISTS(SELECT 1 FROM host_publications p WHERE p.video_id=v.id)
   ${reorder ? "" : "OR EXISTS(SELECT 1 FROM host_media m WHERE m.video_id=v.id)"}
  ) LIMIT 1`,
				[stacks.map((s) => s.version_stack_id), reorder ? null : folderId],
			)
		).rows;
		if (protectedRows.length)
			throw new HostError(
				"host_identity_conflict",
				reorder
					? "This stack belongs to an editor sequence. Restore a revision in the editor instead of reordering legacy versions."
					: "Host-backed originals and editor sequence stacks cannot move across folders.",
				409,
			);
		await next();
	});

	routes.use("/api/search", async (c, next) => {
		if ((c.req.query("types") ?? "").split(",").some((t) => ["frames", "speech", "shots"].includes(t)))
			return disabled(c);
		await next();
	});
	for (const router of [
		legacyMemberRoutes,
		legacyTrashRoutes,
		attachmentsRoutes,
		whoamiRoutes,
		teamRoutes,
		foldersRoutes,
		videosRoutes,
		versionsRoutes,
		videoTimelineRoutes,
		conformRoutes,
		linksRoutes,
		commentsRoutes,
		metadataRoutes,
		searchRoutes,
		socialRoutes,
		selectsRoutes,
		stringoutsRoutes,
	])
		routes.route("/api", router);
	routes.all("*", disabled);
	return app;
}
