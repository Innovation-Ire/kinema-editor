import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono, type ErrorHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { commentsRoutes } from "../../../worker/api/comments.ts";
import { foldersRoutes } from "../../../worker/api/folders.ts";
import { videosRoutes } from "../../../worker/api/videos.ts";
import { versionsRoutes } from "../../../worker/api/versions.ts";
import { linksRoutes } from "../../../worker/api/links.ts";
import { searchRoutes } from "../../../worker/api/search.ts";
import { metadataRoutes } from "../../../worker/api/metadata.ts";
import { socialRoutes } from "../../../worker/api/social.ts";
import { selectsRoutes } from "../../../worker/api/selects.ts";
import { stringoutsRoutes } from "../../../worker/api/stringouts.ts";
import { teamRoutes } from "../../../worker/api/teams.ts";
import { whoamiRoutes } from "../../../worker/api/whoami.ts";
import { buildPrincipal } from "../../../worker/api/key-scope.ts";
import { getDb } from "../../../worker/db/client.ts";
import { users } from "../../../worker/db/schema.ts";
import type { AppEnv } from "../../../worker/http.ts";
import { errorBody, isErrorCode } from "../../../worker/http.ts";
import { HostError } from "../db/repository.ts";
import type { Pool } from "../db/pool.ts";
import type { SessionService, AuthenticatedSession } from "../security/sessions.ts";
import { LegacyDatabase } from "./database.ts";
import { UnsupportedLegacySql } from "./sql.ts";
import { legacyEvents } from "./events.ts";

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
	config?: { origin?: string };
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

/** Mount at /; the existing handlers retain their /api paths and contracts. */
export function createLegacyService(options: LegacyOptions) {
	const { pool, sessions } = options;
	const app = new Hono<AppEnv>();
	const authenticated = new WeakMap<Request, AuthenticatedSession>();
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
		if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) sessions.assertCsrf(c.req.raw, session);
		await sessions.rateLimit(`legacy:${session.id}`, 600, 60);
		const owner = await pool.query("SELECT user_id FROM host_owner WHERE user_id=$1", [session.userId]);
		if (!owner.rows.length)
			throw new HostError("forbidden", "Standalone review is restricted to the host owner", 403);
		if (c.req.method === "GET" && ["/api/events", "/api/events/stream"].includes(c.req.path)) {
			c.res = await legacyEvents(pool, sessions, c.req.raw);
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
			// The child router receives a real ExecutionContext; await side effects before releasing its transaction.
			const response = await routes.fetch(c.req.raw, c.env, {
				waitUntil: (work: Promise<unknown>) => {
					background.push(work);
				},
				passThroughOnException: () => {},
			} as ExecutionContext);
			await Promise.all(background);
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
	routes.use("/api/search", async (c, next) => {
		if ((c.req.query("types") ?? "").split(",").some((t) => ["frames", "speech", "shots"].includes(t)))
			return disabled(c);
		await next();
	});
	routes.use("/api/team/members/*", async (c, next) => {
		if (!["GET", "HEAD"].includes(c.req.method)) return disabled(c);
		await next();
	});
	routes.use("/api/*", async (c, next) => {
		if (
			c.req.method === "DELETE" &&
			/^\/api\/(videos|folders)\/[^/]+$/.test(c.req.path) &&
			c.req.query("dryRun") !== "true"
		)
			return disabled(c);
		await next();
	});
	for (const router of [
		whoamiRoutes,
		teamRoutes,
		foldersRoutes,
		videosRoutes,
		versionsRoutes,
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
