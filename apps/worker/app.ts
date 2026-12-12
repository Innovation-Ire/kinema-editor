// Hono app: mounts one router per area. Every /api route must have an entry
// in shared/operations.ts (apps/worker/test/registry.test.ts checks it); this file
// only wires them together and owns the error format.
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { agentMediaRoutes } from "./api/agent-media.ts";
import { attachmentsRoutes } from "./api/attachments.ts";
import { auditRoutes, auditWrites } from "./api/audit.ts";
import { batchRoutes } from "./api/batch.ts";
import { clipsRoutes } from "./api/clips.ts";
import { collectionsRoutes } from "./api/collections.ts";
import { commentsRoutes } from "./api/comments.ts";
import { conformRoutes } from "./api/conform.ts";
import { enforceApiKey } from "./api/enforce.ts";
import { filesRoutes } from "./api/files.ts";
import { foldersRoutes } from "./api/folders.ts";
import { idempotency } from "./api/idempotency.ts";
import { importRoutes } from "./api/imports.ts";
import { invitesRoutes } from "./api/invites.ts";
import { keysRoutes } from "./api/keys.ts";
import { linksRoutes } from "./api/links.ts";
import { mediaIndexRoutes } from "./api/media-index.ts";
import { metadataRoutes } from "./api/metadata.ts";
import { playbackRoutes } from "./api/playback.ts";
import { qcRoutes } from "./api/qc.ts";
import { roomsRoutes } from "./api/rooms.ts";
import { searchRoutes } from "./api/search.ts";
import { selectsRoutes } from "./api/selects.ts";
import { socialRoutes } from "./api/social.ts";
import { storageRoutes } from "./api/storage.ts";
import { storageClassRoutes } from "./api/storage-classes.ts";
import { storagePolicyRoutes } from "./api/storage-policy.ts";
import { stringoutsRoutes } from "./api/stringouts.ts";
import { teamRoutes } from "./api/teams.ts";
import { trashRoutes } from "./api/trash.ts";
import { versionsRoutes } from "./api/versions.ts";
import { videoTimelineRoutes } from "./api/video-timeline.ts";
import { videosRoutes } from "./api/videos.ts";
import { whoamiRoutes } from "./api/whoami.ts";
import { rejectCrossSiteWrites, requireUser } from "./auth.ts";
import { eventsRoutes, webhooksRoutes } from "./events/routes.ts";
import { type ApiErrorCause, type AppEnv, errorBody, isErrorCode } from "./http.ts";
import { mcpRoutes } from "./mcp/routes.ts";
import { qcCallbackRoutes } from "./qc/callback.ts";
import { signinRoutes } from "./signin/routes.ts";
import { currentTiming, instrumentEnv, newTiming, runWithTiming, serverTimingHeader } from "./timing.ts";
import { videoWebhookRoutes } from "./webhooks/video.ts";

export const app = new Hono<AppEnv>();

/**
 * Server-Timing on every response (apps/worker/timing.ts): bindings are timed for
 * the whole request. In-process /api calls (MCP tools) join the outer
 * request's timing and count as internal calls; only the outer response gets
 * the header.
 */
const serverTiming = createMiddleware<AppEnv>(async (c, next) => {
	c.env = instrumentEnv(c.env);
	const parent = currentTiming();
	if (parent) {
		parent.internalCalls++;
		await next();
		return;
	}
	const timing = newTiming();
	await runWithTiming(timing, next);
	if (c.res.status === 101) return; // a WebSocket upgrade's headers are immutable
	try {
		c.res.headers.set("Server-Timing", serverTimingHeader(timing));
	} catch {
		// A passed-through response with immutable headers: skip the header.
	}
});
app.use("*", serverTiming);

/** Every request gets an id: the caller's Kinema-Request-Id (batch sub-requests), else cf-ray, else random. */
const requestIds = createMiddleware<AppEnv>(async (c, next) => {
	const given = c.req.header("kinema-request-id")?.trim();
	const ray = c.req.header("cf-ray")?.trim();
	const requestId =
		given && /^[\w.:-]{1,100}$/.test(given) ? given : ray ? `req_${ray}` : `req_${crypto.randomUUID()}`;
	c.set("requestId", requestId);
	c.header("Kinema-Request-Id", requestId);
	await next();
});
app.use("*", requestIds);

app.onError((err, c) => {
	const requestId = c.var.requestId ?? "unknown";
	if (err instanceof HTTPException) {
		const cause = (err.cause ?? {}) as Partial<ApiErrorCause>;
		const code = isErrorCode(cause.code) ? cause.code : "internal";
		return c.json(
			errorBody(c, code, err.message, { hint: cause.hint, details: cause.details }),
			err.status as ContentfulStatusCode,
			{ ...cause.headers, "Kinema-Request-Id": requestId },
		);
	}
	console.error("unhandled error", requestId, err);
	return c.json(errorBody(c, "internal", "Something went wrong."), 500, {
		"Kinema-Request-Id": requestId,
	});
});

app.notFound((c) =>
	c.json(errorBody(c, "not_found", "No such endpoint. The reference is at /docs.md."), 404),
);

app.get("/api/health", (c) => c.json({ ok: true }));

// Webhooks authenticate by signature, not Access. The video provider's is at
// the path Mux's webhook is configured with.
app.route("/webhooks/mux", videoWebhookRoutes);
// QC results from the container, HMAC-signed with the run's token (apps/worker/qc/callback.ts).
app.route("/webhooks/qc", qcCallbackRoutes);

// MCP server, OpenAPI and agent docs: their own bearer-key auth (apps/worker/mcp).
app.route("/", mcpRoutes);

// Built-in sign-in (AUTH_MODE=builtin): setup, sign-in, sign-out, password and
// invite accepts. Browser-only and outside the API registry (apps/worker/signin).
// Its writes get the same cross-site guard as /api.
app.use("/auth/*", rejectCrossSiteWrites);
app.route("/auth", signinRoutes);

// Cross-site writes are refused before authentication, so a forged request
// never reaches JWT verification or the users upsert (which writes to D1).
app.use("/api/*", rejectCrossSiteWrites);
// Everything else under /api requires an API key or an Access identity.
app.use("/api/*", requireUser);
// Audit wraps everything after authentication, so refused writes are recorded too.
app.use("/api/*", auditWrites);
// API keys: scopes, roles and folder/kind constraints from shared/operations.ts.
app.use("/api/*", enforceApiKey);
app.use("/api/*", idempotency);
app.route("/api", whoamiRoutes);
app.route("/api", teamRoutes);
app.route("/api", trashRoutes);
app.route("/api", metadataRoutes);
app.route("/api", invitesRoutes);
app.route("/api", foldersRoutes);
app.route("/api", searchRoutes);
app.route("/api", videosRoutes);
app.route("/api", versionsRoutes);
app.route("/api", linksRoutes);
app.route("/api", filesRoutes);
app.route("/api", importRoutes);
app.route("/api", playbackRoutes);
app.route("/api", agentMediaRoutes);
app.route("/api", commentsRoutes);
app.route("/api", attachmentsRoutes);
app.route("/api", selectsRoutes);
app.route("/api", stringoutsRoutes);
app.route("/api", collectionsRoutes);
app.route("/api", roomsRoutes);
app.route("/api", eventsRoutes);
app.route("/api", webhooksRoutes);
app.route("/api", keysRoutes);
app.route("/api", auditRoutes);
app.route("/api", batchRoutes);
app.route("/api", socialRoutes);
app.route("/api", qcRoutes);
app.route("/api", mediaIndexRoutes);
app.route("/api", storageRoutes);
app.route("/api", storageClassRoutes);
app.route("/api", storagePolicyRoutes);
app.route("/api", clipsRoutes);
app.route("/api", videoTimelineRoutes);
app.route("/api", conformRoutes);
