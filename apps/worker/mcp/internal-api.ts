// Calls the real /api routes in-process, as the MCP caller. Every MCP tool
// goes through here, so authentication, scopes, key constraints, rate limits,
// idempotency and the audit log are enforced by the API itself, in one place.
import type { WhoAmIResponse } from "#shared/api.ts";
import type { HttpMethod } from "#shared/operations.ts";
import { CLIENT_HEADERS, callApiAs } from "../api/call-api-as.ts";
import { preauthenticate } from "../auth.ts";
import type { TeamRow } from "../db/client.ts";
import type { Principal } from "../http.ts";
import { rememberSite, type Site } from "./site.ts";

/** Who is calling /mcp, and how to call /api as them. */
export type McpCaller = {
	env: Env;
	ctx: ExecutionContext;
	/** The caller's own `Authorization: Bearer knm_...` header, passed through unchanged. */
	authorization: string;
	/** Request headers the API needs from the original request (client IP for allowedIps, user agent for the audit log). */
	forwardedHeaders: Record<string, string>;
	whoami: WhoAmIResponse;
	/** Set when /mcp authenticated the caller in-process: its /api calls skip re-authentication. */
	principal?: Principal;
	team?: TeamRow | null;
	/** The deployment's public addresses, as /mcp was reached (apps/worker/mcp/site.ts). */
	site: Site;
	/**
	 * The call /mcp already sent to authenticate (apps/worker/mcp/routes.ts), served
	 * once to the first tool call that asks for exactly it.
	 */
	firstCall?: FirstCall;
};

/** A GET /mcp sent before the tools ran, and what it returned. */
export type FirstCall = { url: string; result: ApiResult };

export type ApiErrorBody = {
	code: string;
	message: string;
	hint?: string;
	details?: Record<string, unknown>;
	requestId?: string;
};

export type ApiResult<T = unknown> =
	| { ok: true; status: number; data: T }
	| { ok: false; status: number; error: ApiErrorBody; retryAfter: string | null };

export type ApiCallOptions = {
	query?: Record<string, string | number | boolean | undefined | null>;
	body?: unknown;
	idempotencyKey?: string;
	ifMatch?: string;
};

/**
 * Headers copied from the /mcp request onto every in-process /api request:
 * the client headers only. The credential is the bearer key /mcp checked,
 * set as `authorization`; MCP callers don't authenticate with cookies.
 */
export function forwardedHeadersOf(request: Request): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const name of CLIENT_HEADERS) {
		const value = request.headers.get(name);
		if (value) headers[name] = value;
	}
	return headers;
}

/** Path with `:param` segments filled in (URI-encoded). Throws if one is missing. */
export function fillPath(path: string, params: Record<string, unknown>): string {
	return path.replace(/:([A-Za-z]+)/g, (_, name: string) => {
		const value = params[name];
		if (value === undefined || value === null || value === "")
			throw new Error(`missing path parameter ${name}`);
		return encodeURIComponent(String(value));
	});
}

type CallerBase = Pick<McpCaller, "env" | "ctx" | "authorization" | "forwardedHeaders" | "site">;

/** The in-process URL of an /api call. `path` is relative to /api, e.g. "/videos/abc". */
function apiUrl(path: string, query: ApiCallOptions["query"]): URL {
	const url = new URL(`https://internal/api${path}`);
	for (const [key, value] of Object.entries(query ?? {})) {
		if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
	}
	return url;
}

/**
 * Sends one request to /api through the Hono app, with the caller's own
 * Authorization header. `path` is relative to /api, e.g. "/videos/abc".
 */
export async function callApi<T = unknown>(
	caller: CallerBase & Pick<McpCaller, "principal" | "team" | "firstCall">,
	method: HttpMethod,
	path: string,
	options: ApiCallOptions = {},
): Promise<ApiResult<T>> {
	const url = apiUrl(path, options.query);
	const first = caller.firstCall;
	if (
		first &&
		method === "GET" &&
		first.url === url.href &&
		options.body === undefined &&
		!options.idempotencyKey &&
		!options.ifMatch
	) {
		caller.firstCall = undefined;
		return first.result as ApiResult<T>;
	}
	const request = apiRequest(caller, method, url, options);
	if (caller.principal) {
		preauthenticate(request, {
			user: caller.principal.user,
			principal: caller.principal,
			team: caller.team ?? null,
		});
	}
	return apiResult<T>(await sendApiRequest(caller, request));
}

/** The in-process GET /mcp sends first for a tools/call, before the caller is authenticated. */
export function firstCallRequest(caller: CallerBase, path: string, query?: ApiCallOptions["query"]): Request {
	return apiRequest(caller, "GET", apiUrl(path, query), {});
}

function apiRequest(caller: CallerBase, method: HttpMethod, url: URL, options: ApiCallOptions): Request {
	const headers = new Headers({
		...caller.forwardedHeaders,
		authorization: caller.authorization,
		accept: "application/json",
		"content-type": "application/json",
	});
	if (options.idempotencyKey) headers.set("idempotency-key", options.idempotencyKey);
	if (options.ifMatch) headers.set("if-match", options.ifMatch);
	const request = new Request(url, {
		method,
		headers,
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
	});
	rememberSite(request, caller.site);
	return request;
}

/** Runs an in-process request through the Hono app. */
export async function sendApiRequest(
	caller: Pick<McpCaller, "env" | "ctx">,
	request: Request,
): Promise<Response> {
	return callApiAs(caller, request);
}

/** An /api response as a tool sees it. */
export async function apiResult<T = unknown>(response: Response): Promise<ApiResult<T>> {
	const text = await response.text();
	let data: unknown = text;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		// Not JSON (e.g. a VTT transcript or Hono's plain-text 404); keep the text.
	}
	if (response.ok) return { ok: true, status: response.status, data: data as T };
	const body = (data as { error?: Partial<ApiErrorBody> } | null)?.error;
	return {
		ok: false,
		status: response.status,
		error: {
			code: typeof body?.code === "string" ? body.code : `http_${response.status}`,
			message:
				typeof body?.message === "string"
					? body.message
					: typeof data === "string" && data
						? data.slice(0, 300)
						: response.statusText || "Request failed.",
			...(typeof body?.hint === "string" ? { hint: body.hint } : {}),
			...(body?.details && typeof body.details === "object" ? { details: body.details } : {}),
			...(typeof body?.requestId === "string" ? { requestId: body.requestId } : {}),
		},
		retryAfter: response.headers.get("retry-after"),
	};
}

/** "403 insufficient_scope: ... Hint: ..." plus a retry hint for rate limits. */
export function describeApiError(result: Extract<ApiResult, { ok: false }>): string {
	const hint = result.error.hint ? ` Hint: ${result.error.hint}` : "";
	const retry = result.retryAfter ? ` Retry after ${result.retryAfter} seconds.` : "";
	return `${result.status} ${result.error.code}: ${result.error.message}${hint}${retry}`;
}
