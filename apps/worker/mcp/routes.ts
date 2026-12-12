// MCP server (/mcp), OpenAPI document (/openapi.json) and agent docs
// (/llms.txt, /docs.md). Owned by the MCP workstream. Mounted at the root,
// before the /api auth middleware: /mcp authenticates with the caller's API
// key and runs every tool through the normal /api routes, so scopes are
// enforced in one place. The documents are public and contain no secrets.
import { createMcpHandler } from "agents/mcp/server";
import type { Context } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { isHotRoute } from "../api/prefetch.ts";
import { whoamiOf } from "../api/whoami.ts";
import { authenticateApiKey, authenticateFor, rateLimited } from "../auth.ts";
import { currentTeam } from "../bootstrap.ts";
import { getDb, type TeamRow } from "../db/client.ts";
import { type ApiErrorCause, type AppEnv, errorBody, isErrorCode, type Principal } from "../http.ts";
import { currentTiming } from "../timing.ts";
import { docsMarkdown, llmsTxt } from "./docs.ts";
import {
	apiResult,
	type FirstCall,
	firstCallRequest,
	forwardedHeadersOf,
	type McpCaller,
	sendApiRequest,
} from "./internal-api.ts";
import { buildOpenApiDocument } from "./openapi.ts";
import { createKinemaServer, firstToolGet, type McpSurface } from "./server.ts";
import { type Site, siteFor } from "./site.ts";

export const mcpRoutes = new Hono<AppEnv>();

const PUBLIC_HEADERS = {
	"Cache-Control": "public, max-age=300",
	"Access-Control-Allow-Origin": "*",
};

// Generated once per isolate and site: they depend only on the code and the addresses they print.
type Generated = { openApi?: string; llms?: string; markdown?: string };
const generated = new Map<string, Generated>();
const generatedFor = (site: Site): Generated => {
	const key = `${site.apiOrigin} ${site.appOrigin}`;
	let entry = generated.get(key);
	if (!entry) {
		entry = {};
		generated.set(key, entry);
	}
	return entry;
};

mcpRoutes.get("/openapi.json", (c) => {
	const site = siteFor(c.env, c.req.raw);
	const entry = generatedFor(site);
	entry.openApi ??= JSON.stringify(buildOpenApiDocument(site), null, 2);
	return c.body(entry.openApi, 200, { ...PUBLIC_HEADERS, "Content-Type": "application/json; charset=utf-8" });
});

mcpRoutes.get("/llms.txt", (c) => {
	const site = siteFor(c.env, c.req.raw);
	const entry = generatedFor(site);
	entry.llms ??= llmsTxt(site);
	return c.body(entry.llms, 200, { ...PUBLIC_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
});

mcpRoutes.get("/docs.md", (c) => {
	const site = siteFor(c.env, c.req.raw);
	const entry = generatedFor(site);
	entry.markdown ??= docsMarkdown(site);
	return c.body(entry.markdown, 200, { ...PUBLIC_HEADERS, "Content-Type": "text/markdown; charset=utf-8" });
});

const BEARER = /^Bearer\s+knm_\S+$/i;

mcpRoutes.all("/mcp", async (c) => {
	// Hono's ExecutionContext type is narrower than the Workers one it wraps.
	const ctx = c.executionCtx as ExecutionContext;
	// CORS preflight carries no credentials; the handler answers it without building a server.
	if (c.req.method === "OPTIONS") {
		return createMcpHandler(() => {
			throw new Error("unreachable: preflight");
		})(c.req.raw, c.env, ctx);
	}

	const authorization = c.req.header("authorization")?.trim() ?? "";
	if (!BEARER.test(authorization)) {
		return c.json(errorBody(c, "unauthenticated", "Send an API key: Authorization: Bearer knm_…"), 401, {
			"WWW-Authenticate": 'Bearer realm="kinema"',
		});
	}

	const surface: McpSurface = c.req.query("tools") === "ops" ? "ops" : "lean";
	const base = {
		env: c.env,
		ctx,
		authorization,
		forwardedHeaders: forwardedHeadersOf(c.req.raw),
		site: siteFor(c.env, c.req.raw),
	};
	// Authenticate in-process with the same code /api uses (apps/worker/auth.ts), once:
	// the tools' own /api calls then reuse this principal instead of
	// authenticating again. For a tools/call whose first /api call is a hot GET,
	// that call is sent now with the caller's key, so the key read rides in the
	// route's first D1 batch (apps/worker/api/prefetch.ts); anything else (initialize,
	// tools/list, a write) reads the key alone: one D1 round trip for the key, its
	// user and the team, plus the rate limiter.
	let principal: Principal;
	let team: TeamRow;
	let firstCall: FirstCall | undefined;
	const first = await firstGetOf(c.req.raw, surface);
	const request = first ? firstCallRequest(base, first.path, first.query) : null;
	if (request && isHotRoute("GET", new URL(request.url).pathname)) {
		const outcome = authenticateFor(request);
		const response = await sendApiRequest(base, request);
		if (outcome.error !== undefined) return keyRefused(c, outcome.error);
		if (outcome.rateLimited) return rateLimited(c);
		if (!outcome.who) throw new Error("/mcp: the first call wasn't authenticated");
		({ principal } = outcome.who);
		team = outcome.who.team ?? (await currentTeam(getDb(c.env)));
		firstCall = { url: request.url, result: await apiResult(response) };
	} else {
		const db = getDb(c.env);
		const authStarted = performance.now();
		let rejection: Response | null;
		try {
			rejection = await authenticateApiKey(c, db, authorization.replace(/^Bearer\s+/i, ""));
		} catch (error) {
			return keyRefused(c, error);
		}
		if (rejection) return rejection;
		principal = c.var.principal;
		team = await currentTeam(db);
		const timing = currentTiming();
		if (timing) timing.authMs += performance.now() - authStarted;
	}
	const caller: McpCaller = { ...base, principal, team, whoami: whoamiOf(principal, team), firstCall };
	const response = await createMcpHandler(() => createKinemaServer(caller, surface))(c.req.raw, c.env, ctx);
	return asJsonWhenSingle(c.req.raw, response);
});

/** An API error from authenticating the key, in the API's format; anything else is rethrown. */
function keyRefused(c: Context<AppEnv>, error: unknown): Response {
	if (!(error instanceof HTTPException)) throw error;
	const cause = (error.cause ?? {}) as Partial<ApiErrorCause>;
	const code = isErrorCode(cause.code) ? cause.code : "internal";
	const headers: Record<string, string> = { ...cause.headers };
	if (error.status === 401) headers["WWW-Authenticate"] = 'Bearer realm="kinema", error="invalid_token"';
	return c.json(
		errorBody(c, code, error.message, { hint: cause.hint, details: cause.details }),
		error.status as ContentfulStatusCode,
		headers,
	);
}

/** Bodies past this aren't read twice (a hot GET's tool call is a few hundred bytes). */
const MAX_PEEK_BYTES = 64 * 1024;

/** For a single JSON-RPC tools/call, the GET its tool makes first (server.ts firstToolGet), or null. */
async function firstGetOf(request: Request, surface: McpSurface) {
	if (request.method !== "POST" || !(request.headers.get("content-type") ?? "").includes("application/json"))
		return null;
	if (Number(request.headers.get("content-length") ?? 0) > MAX_PEEK_BYTES) return null;
	let message: unknown;
	try {
		message = await request.clone().json();
	} catch {
		return null; // the SDK answers a malformed body itself
	}
	if (!message || typeof message !== "object" || Array.isArray(message)) return null;
	const { method, params } = message as {
		method?: unknown;
		params?: { name?: unknown; arguments?: unknown };
	};
	if (method !== "tools/call" || typeof params?.name !== "string") return null;
	return firstToolGet(surface, params.name, params.arguments);
}

/** How long a stream is held back to see whether it is a single result. Under the SDK's 15 s keep-alive. */
const SINGLE_RESULT_WAIT_MS = 10_000;

const dataLines = (text: string) =>
	text
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trim())
		.filter((data) => data.length > 0);

/**
 * The SDK's legacy (2025-era) lane always answers a POST with an SSE stream,
 * even for a single result. When the client accepts JSON and the stream ends
 * (within SINGLE_RESULT_WAIT_MS) holding exactly one message, answer with that
 * message as JSON instead (what the spec's JSON response mode does):
 * Cloudflare compresses it, and the response headers (Server-Timing) are sent
 * after the work, not before it. Anything else (progress messages, a long
 * wait_for_video_ready) streams on as SSE, starting with what was held back.
 */
async function asJsonWhenSingle(request: Request, response: Response): Promise<Response> {
	const type = response.headers.get("content-type") ?? "";
	const accept = request.headers.get("accept") ?? "";
	if (
		request.method !== "POST" ||
		!response.body ||
		!type.includes("text/event-stream") ||
		!accept.includes("application/json")
	)
		return response;
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const held: Uint8Array[] = [];
	let text = "";
	let done = false;
	let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
	const deadline = Date.now() + SINGLE_RESULT_WAIT_MS;
	while (true) {
		pending ??= reader.read();
		const left = deadline - Date.now();
		if (left <= 0) break;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = await Promise.race([
			pending,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), left);
			}),
		]).finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		});
		if (read === null) break;
		pending = null;
		if (read.done) {
			done = true;
			break;
		}
		held.push(read.value);
		text += decoder.decode(read.value, { stream: true });
		if (dataLines(text).length > 1) break;
	}
	const headers = new Headers(response.headers);
	const messages = dataLines(text);
	if (done && messages.length === 1) {
		headers.set("content-type", "application/json");
		headers.delete("content-length");
		return new Response(messages[0], { status: response.status, headers });
	}
	const rest = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of held) controller.enqueue(chunk);
			if (done) controller.close();
		},
		async pull(controller) {
			const read = await (pending ?? reader.read());
			pending = null;
			if (read.done) controller.close();
			else controller.enqueue(read.value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
	return new Response(rest, { status: response.status, headers });
}
