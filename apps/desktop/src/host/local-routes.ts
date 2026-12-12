// Desktop-only endpoints, mounted in front of the Worker app under /api/local
// (no Worker change): workspaces, a file's local video, and the presenter that
// lets an agent show something in the window. The same operations are MCP
// tools (src/host/mcp-proxy.ts). Errors use the Worker's error body.
import { Hono } from "hono";
import type { LocalWorkspace, PresenterEvent } from "../shared/bridge.ts";

export type LocalVideo = {
	videoId: string;
	workspaceId: string;
	relPath: string;
	absPath: string;
	kind: "raw" | "cut";
	stack: string | null;
	version: number | null;
	variant: string | null;
	sizeBytes: number;
	mtimeMs: number;
	missing: boolean;
};

export type CallerApi = <T = unknown>(
	method: "GET" | "POST" | "PATCH" | "DELETE",
	path: string,
	body?: unknown,
) => Promise<{ status: number; data: T }>;

export type Caller = { token: string; window: boolean; api: CallerApi };

export type LocalPlaybackUrl = { mode: "direct" | "hls"; url: string; mimeType: string };

export type LocalRoutesDeps = {
	/** The caller for a bearer token, or null when it isn't one of the local tokens. */
	callerFor(token: string): Caller | null;
	workspaces(): LocalWorkspace[];
	lookupVideo(videoId: string): LocalVideo | null;
	lookupPath(absPath: string): LocalVideo | null;
	openWorkspace(path: string): Promise<LocalWorkspace>;
	closeWorkspace(id: string): Promise<void>;
	present(event: PresenterEvent): Promise<{ delivered: boolean; listeners: number }>;
	/** Window callers get kinema-local:// URLs; agents get null (they have the path). */
	playback(videoId: string, caller: Caller): Promise<LocalPlaybackUrl | null>;
	status(): Record<string, unknown>;
};

export class LocalApiError extends Error {
	constructor(
		readonly status: 400 | 401 | 404 | 409 | 500 | 502,
		readonly code: string,
		message: string,
		readonly hint?: string,
	) {
		super(message);
	}
}

function errorJson(error: LocalApiError, requestId: string) {
	return {
		error: {
			code: error.code,
			message: error.message,
			...(error.hint ? { hint: error.hint } : {}),
			docs: "apps/desktop/AGENTS.md",
			requestId,
		},
	};
}

// ---------------------------------------------------------------------------
// Operations (shared by the routes and the MCP tools)

export type PresentInput = {
	videoId?: unknown;
	path?: unknown;
	t?: unknown;
	range?: unknown;
	compareWith?: unknown;
	showCommentId?: unknown;
};

const optionalString = (value: unknown, name: string): string | null => {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || !value.trim()) {
		throw new LocalApiError(400, "invalid_body", `${name} must be a non-empty string.`);
	}
	return value.trim();
};

const optionalSeconds = (value: unknown, name: string): number | null => {
	if (value === undefined || value === null) return null;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new LocalApiError(400, "invalid_body", `${name} must be a number of seconds, 0 or more.`);
	}
	return value;
};

async function requireVideo(caller: Caller, videoId: string, field: string): Promise<void> {
	const res = await caller.api("GET", `/videos/${encodeURIComponent(videoId)}`);
	if (res.status === 404) throw new LocalApiError(404, "not_found", `${field}: no video ${videoId}.`);
	if (res.status >= 400)
		throw new LocalApiError(502, "lookup_failed", `${field}: couldn't read video ${videoId}.`);
}

export async function present(deps: LocalRoutesDeps, caller: Caller, input: PresentInput) {
	let videoId = optionalString(input.videoId, "videoId");
	const path = optionalString(input.path, "path");
	if (!videoId && !path) throw new LocalApiError(400, "invalid_body", "Give videoId or path.");
	let local: LocalVideo | null = null;
	if (!videoId && path) {
		local = deps.lookupPath(path);
		if (!local) {
			throw new LocalApiError(
				404,
				"not_indexed",
				`${path} isn't a video in an open workspace.`,
				"Open its folder first: POST /api/local/workspaces { path }, then retry once it is indexed.",
			);
		}
		videoId = local.videoId;
	}
	if (!videoId) throw new LocalApiError(400, "invalid_body", "Give videoId or path.");
	const t = optionalSeconds(input.t, "t");
	let range: { start: number; end: number } | null = null;
	if (input.range !== undefined && input.range !== null) {
		const r = input.range as { start?: unknown; end?: unknown };
		const start = optionalSeconds(r.start, "range.start");
		const end = optionalSeconds(r.end, "range.end");
		if (start === null || end === null || end <= start) {
			throw new LocalApiError(400, "invalid_body", "range needs start < end, in seconds.");
		}
		range = { start, end };
	}
	const compareWith = optionalString(input.compareWith, "compareWith");
	const showCommentId = optionalString(input.showCommentId, "showCommentId");
	await requireVideo(caller, videoId, "videoId");
	if (compareWith) await requireVideo(caller, compareWith, "compareWith");
	if (showCommentId) {
		const res = await caller.api<{ comment?: { videoId?: string } }>(
			"GET",
			`/comments/${encodeURIComponent(showCommentId)}`,
		);
		if (res.status === 404)
			throw new LocalApiError(404, "not_found", `showCommentId: no comment ${showCommentId}.`);
		if (res.data.comment?.videoId && res.data.comment.videoId !== videoId) {
			throw new LocalApiError(400, "invalid_body", "showCommentId belongs to another video.");
		}
	}
	local ??= deps.lookupVideo(videoId);
	const event: PresenterEvent = {
		type: "present",
		videoId,
		t: t ?? range?.start ?? null,
		range,
		compareWith,
		showCommentId,
		workspaceId: local?.workspaceId ?? null,
		requestedAt: Date.now(),
	};
	const { delivered, listeners } = await deps.present(event);
	return { event, delivered, listeners };
}

export function fileInfo(deps: LocalRoutesDeps, path: unknown) {
	const abs = optionalString(path, "path");
	if (!abs) throw new LocalApiError(400, "invalid_query", "path is required.");
	const video = deps.lookupPath(abs);
	if (!video) {
		throw new LocalApiError(
			404,
			"not_indexed",
			`${abs} isn't indexed.`,
			"Is its folder open as a workspace (GET /api/local/workspaces), and has the file stopped growing?",
		);
	}
	return { video };
}

export async function openWorkspace(deps: LocalRoutesDeps, path: unknown) {
	const abs = optionalString(path, "path");
	if (!abs?.startsWith("/"))
		throw new LocalApiError(400, "invalid_body", "path must be an absolute folder path.");
	return { workspace: await deps.openWorkspace(abs) };
}

// ---------------------------------------------------------------------------
// Routes

export function createLocalRoutes(deps: LocalRoutesDeps): Hono<{ Variables: { caller: Caller } }> {
	const app = new Hono<{ Variables: { caller: Caller } }>();

	app.onError((error, c) => {
		const requestId = c.req.header("kinema-request-id") ?? `req_${crypto.randomUUID()}`;
		const known =
			error instanceof LocalApiError ? error : new LocalApiError(500, "internal", "Something went wrong.");
		return c.json(errorJson(known, requestId), known.status);
	});
	app.notFound((c) =>
		c.json(
			errorJson(
				new LocalApiError(
					404,
					"not_found",
					"No such local endpoint.",
					"See apps/desktop/AGENTS.md for /api/local.",
				),
				`req_${crypto.randomUUID()}`,
			),
			404,
		),
	);

	app.use("*", async (c, next) => {
		const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization")?.trim() ?? "");
		const caller = match?.[1] ? deps.callerFor(match[1]) : null;
		if (!caller) {
			throw new LocalApiError(
				401,
				"unauthenticated",
				"Send the local token: Authorization: Bearer <token from ~/.kinema/local.json>.",
			);
		}
		c.set("caller", caller);
		await next();
	});

	app.get("/api/local/status", (c) => c.json(deps.status()));

	app.get("/api/local/workspaces", (c) => c.json({ data: deps.workspaces(), nextCursor: null }));

	app.post("/api/local/workspaces", async (c) => {
		const body = (await c.req.json().catch(() => ({}))) as { path?: unknown };
		return c.json(await openWorkspace(deps, body.path), 201);
	});

	app.delete("/api/local/workspaces/:id", async (c) => {
		const id = c.req.param("id");
		if (!deps.workspaces().some((w) => w.id === id)) {
			throw new LocalApiError(404, "not_found", `No open workspace ${id}.`);
		}
		await deps.closeWorkspace(id);
		return c.json({ closed: id });
	});

	app.get("/api/local/files", (c) => c.json(fileInfo(deps, c.req.query("path"))));

	app.get("/api/local/videos/:videoId", async (c) => {
		const videoId = c.req.param("videoId");
		const caller = c.get("caller");
		await requireVideo(caller, videoId, "videoId");
		const local = deps.lookupVideo(videoId);
		const playback = await deps.playback(videoId, caller);
		return c.json({ video: { videoId, local, playback } });
	});

	app.post("/api/local/present", async (c) => {
		const body = (await c.req.json().catch(() => null)) as PresentInput | null;
		if (!body || typeof body !== "object")
			throw new LocalApiError(400, "invalid_body", "Send a JSON object.");
		return c.json(await present(deps, c.get("caller"), body));
	});

	return app;
}
