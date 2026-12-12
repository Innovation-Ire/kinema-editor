// In-process /api calls made on someone's behalf (POST /api/batch's
// sub-requests, smart collections' GET /videos, every MCP tool): the request
// runs through the whole app, so authentication, scopes, key constraints, the
// rate limit, idempotency and the audit log apply exactly as if it had been
// sent on its own.
import type { Context, ExecutionContext } from "hono";
import type { AppEnv } from "../http.ts";

/**
 * Request headers that carry the caller's credentials, as auth reads them: a
 * bearer key, the Cloudflare Access JWT (header or CF_Authorization cookie)
 * and the session cookie.
 */
export const CREDENTIAL_HEADERS = ["authorization", "cf-access-jwt-assertion", "cookie"] as const;

/**
 * Request headers that say where the call came from: the client IP (a key's
 * allowedIps, the per-IP rate limit, the audit log) and the user agent (the
 * audit log).
 */
export const CLIENT_HEADERS = ["cf-connecting-ip", "user-agent"] as const;

/**
 * The caller's credentials and client headers from the request being served,
 * and nothing else. Origin and Sec-Fetch-Site are left behind: the request
 * being served already passed the CSRF check.
 */
export function callerHeaders(c: Context<AppEnv>): Headers {
	const headers = new Headers();
	for (const name of [...CREDENTIAL_HEADERS, ...CLIENT_HEADERS]) {
		const value = c.req.header(name);
		if (value) headers.set(name, value);
	}
	return headers;
}

/** What an in-process call runs with: the bindings and, outside tests, the execution context. */
export type ApiCallContext = { env: Env; ctx: ExecutionContext | undefined };

/** The env and execution context of the request being served. */
export function callContextOf(c: Context<AppEnv>): ApiCallContext {
	let ctx: ExecutionContext | undefined;
	try {
		ctx = c.executionCtx;
	} catch {
		ctx = undefined; // app.request without a context (tests)
	}
	return { env: c.env, ctx };
}

/** Runs `request` through the Hono app, as whoever its headers say. */
export async function callApiAs(call: ApiCallContext, request: Request): Promise<Response> {
	// Imported lazily: app.ts mounts the routes that call this, so a static import would be circular.
	const { app } = await import("../app.ts");
	return app.fetch(request, call.env, call.ctx);
}
