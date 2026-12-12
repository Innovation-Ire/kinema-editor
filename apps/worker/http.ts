// Shared Hono types and error helpers for every router in apps/worker/api.
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ApiKeyConstraints, Scope } from "#shared/api.ts";
import { type ApiError, ERROR_CODES, type ErrorCode, errorDocsUrl } from "#shared/contract.ts";
import type { ApiKeyRow } from "./api/key-store.ts";
import type { Prefetched } from "./api/prefetch.ts";
import type { Db, UserRow } from "./db/client.ts";
import { siteFor } from "./mcp/site.ts";

/**
 * Who is calling. Access users get every scope their role allows; API keys get
 * their scopes intersected with their user's current role, plus constraints.
 */
export type Principal = {
	user: UserRow;
	key: ApiKeyRow | null;
	effectiveScopes: ReadonlySet<Scope>;
	constraints: ApiKeyConstraints | null;
	/** A built-in sign-in browser session (Better Auth, apps/worker/signin/better-auth.ts), not Access. */
	viaSession?: boolean;
};

export type AppEnv = {
	Bindings: Env;
	Variables: {
		/** The signed-in user, upserted from the Access identity (apps/worker/auth.ts). */
		user: UserRow;
		db: Db;
		/** Set by apps/worker/auth.ts for every /api request (Access or API key). */
		principal: Principal;
		/** Set first for every request (apps/worker/app.ts); echoed as Kinema-Request-Id and in errors. */
		requestId: string;
		/** The browser session's id, for built-in sign-in sessions only (apps/worker/signin/better-auth.ts). */
		sessionId: string;
		/** A hot route's first wave, read with authentication and kept for this principal (apps/worker/api/prefetch.ts). */
		prefetched: Prefetched;
	};
};

export type ApiErrorOptions = {
	/** Overrides the code's default hint (ERROR_CODES). */
	hint?: string;
	details?: Record<string, unknown>;
	/** Extra response headers (e.g. Retry-After). */
	headers?: Record<string, string>;
};

/** What app.onError needs to build the error body; carried as the HTTPException cause. */
export type ApiErrorCause = { code: ErrorCode } & ApiErrorOptions;

/** Throw from a handler; app.onError turns it into the standard error body. */
export function apiError(
	status: ContentfulStatusCode,
	code: ErrorCode,
	message: string,
	options: ApiErrorOptions = {},
): never {
	throw new HTTPException(status, { message, cause: { code, ...options } satisfies ApiErrorCause });
}

/**
 * The standard error body: `{ error: { code, message, hint, docs, details?, requestId } }`.
 * `docs` links into the guide on this deployment's API host (apps/worker/mcp/site.ts).
 */
export function errorBody(
	c: Context<AppEnv>,
	code: ErrorCode,
	message: string,
	options: Pick<ApiErrorOptions, "hint" | "details"> = {},
): ApiError {
	return {
		error: {
			code,
			message,
			hint: options.hint ?? ERROR_CODES[code].hint,
			docs: errorDocsUrl(code, siteFor(c.env, c.req.raw).apiOrigin),
			...(options.details ? { details: options.details } : {}),
			requestId: c.var.requestId ?? "unknown",
		},
	};
}

export function isErrorCode(value: unknown): value is ErrorCode {
	return typeof value === "string" && value in ERROR_CODES;
}

export function newId(): string {
	return crypto.randomUUID();
}
