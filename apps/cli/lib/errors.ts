// Exit codes and the mapping from API errors to messages that tell an agent
// (or a person) exactly what to do next. See apps/cli/AGENTS.md.

import { SCOPES } from "#shared/api.ts";
import { ApiError, AuthError } from "./api.ts";

export const EXIT = { ok: 0, error: 1, usage: 2, auth: 3, notFound: 4, conflict: 5 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** Bad arguments or flags; exits 2. */
export class UsageError extends Error {
	constructor(
		message: string,
		/** The command whose usage to show with the error. */
		readonly command?: string,
	) {
		super(message);
		this.name = "UsageError";
	}
}

/** Something the user asked for already exists locally (e.g. a download target); exits 5. */
export class ConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConflictError";
	}
}

/** Something named on the command line doesn't exist (e.g. a team); exits 4. */
export class NotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NotFoundError";
	}
}

/** The stable error shape printed with --json: `{ "error": CliError }`. */
export type CliError = {
	code: string;
	message: string;
	/** What to do about it, when there is something to do. */
	hint: string | null;
	/** HTTP status, for errors from the API. */
	status: number | null;
	exitCode: ExitCode;
	/** For insufficient_scope: the scope the key is missing. */
	scope?: string;
	/** For rate_limited: seconds to wait before retrying. */
	retryAfterSeconds?: number;
	/** For precondition_failed: the resource's current etag (re-read, then retry with it). */
	etag?: string;
	/** The server's Kinema-Request-Id, for errors from the API. */
	requestId?: string;
};

const NEW_KEY =
	"create a new key (kinema keys create, or in the Kinema web app) and store it with: kinema login --key";

/** The scope an insufficient_scope message names, if it names one. */
export function scopeIn(message: string): string | undefined {
	// Longest first, so "comments:write" is not read as a shorter scope.
	return [...SCOPES].sort((a, b) => b.length - a.length).find((scope) => message.includes(scope));
}

export function describeError(error: unknown): CliError {
	if (error instanceof UsageError) {
		return {
			code: "usage",
			message: error.message,
			hint: error.command ? `kinema help ${error.command}` : "kinema help",
			status: null,
			exitCode: EXIT.usage,
		};
	}
	if (error instanceof ConflictError) {
		return { code: "conflict", message: error.message, hint: null, status: null, exitCode: EXIT.conflict };
	}
	if (error instanceof NotFoundError) {
		return { code: "not_found", message: error.message, hint: null, status: null, exitCode: EXIT.notFound };
	}
	if (error instanceof AuthError) {
		return { code: error.code, message: error.message, hint: error.hint, status: null, exitCode: EXIT.auth };
	}
	if (error instanceof ApiError) return describeApiError(error);
	return {
		code: "error",
		message: error instanceof Error ? error.message : String(error),
		hint: null,
		status: null,
		exitCode: EXIT.error,
	};
}

function describeApiError(error: ApiError): CliError {
	const base = {
		code: error.code,
		message: error.message,
		status: error.status,
		...(error.requestId ? { requestId: error.requestId } : {}),
	};
	/** The server's own next step: every v2 error has one. */
	const serverHint = error.hint;
	switch (error.code) {
		case "invalid_api_key":
			return {
				...base,
				hint: "the server does not recognise this key; check KINEMA_API_KEY, or store the right key with: kinema login --key",
				exitCode: EXIT.auth,
			};
		case "api_key_expired":
			return { ...base, hint: `this API key has expired; ${NEW_KEY}`, exitCode: EXIT.auth };
		case "api_key_revoked":
			return { ...base, hint: `this API key was revoked; ${NEW_KEY}`, exitCode: EXIT.auth };
		case "insufficient_scope": {
			const missing = error.details?.missingScopes;
			const scope =
				(Array.isArray(missing) && typeof missing[0] === "string" ? missing[0] : undefined) ??
				scopeIn(error.message);
			const needed = scope ? `the ${scope} scope` : "a scope it does not have";
			return {
				...base,
				hint:
					`the API key needs ${needed}. kinema whoami lists the scopes it has; ` +
					`create a key that includes it (kinema keys create --name <name> --scopes ${scope ?? "<scope>"},...) ` +
					"and store it with: kinema login --key",
				exitCode: EXIT.auth,
				...(scope ? { scope } : {}),
			};
		}
		case "outside_key_constraints":
			return {
				...base,
				hint:
					"the API key is limited to some folders or video kinds, and this is outside them. " +
					"kinema whoami shows the limits; work inside them or use a key without them",
				exitCode: EXIT.auth,
			};
		case "ip_not_allowed":
			return {
				...base,
				hint: "the API key only accepts requests from certain IP ranges; run from an allowed network or use another key",
				exitCode: EXIT.auth,
			};
		case "rate_limited": {
			const wait = error.retryAfterSeconds;
			return {
				...base,
				hint:
					`${wait === undefined ? "wait a minute" : `wait ${wait} s`} and retry; make fewer requests at once ` +
					"(kinema batch sends up to 50 in one), or use a key with a higher rate limit (kinema keys create --rate-limit, at most 600 a minute)",
				exitCode: EXIT.error,
				...(wait === undefined ? {} : { retryAfterSeconds: wait }),
			};
		}
		case "idempotency_conflict":
			return {
				...base,
				hint: "the same Idempotency-Key was sent with a different request; use a new key",
				exitCode: EXIT.conflict,
			};
		case "precondition_failed": {
			const etag = typeof error.details?.etag === "string" ? error.details.etag : undefined;
			return {
				...base,
				hint:
					"someone changed it since you read it: read it again, re-apply your change and retry" +
					`${etag ? ` with --if-match ${etag}` : ""}`,
				exitCode: EXIT.conflict,
				...(etag ? { etag } : {}),
			};
		}
	}
	if (error.status === 401) {
		// A server with Kinema's own sign-in takes API keys only (no Cloudflare Access).
		if (error.details?.authMode === "builtin") {
			return {
				...base,
				hint: "create an API key in the web app (Settings → API keys), then store it with: kinema login --key --server <url>",
				exitCode: EXIT.auth,
			};
		}
		return { ...base, hint: "sign in again: kinema login --key (or kinema login)", exitCode: EXIT.auth };
	}
	if (error.status === 403) {
		return {
			...base,
			hint: serverHint ?? "your account's role does not allow this (viewers cannot change anything)",
			exitCode: EXIT.auth,
		};
	}
	if (error.status === 404) {
		return {
			...base,
			hint: "check the id (kinema find <name> looks things up); things outside your key's folders are 404 too",
			exitCode: EXIT.notFound,
		};
	}
	if (error.status === 409 || error.status === 412)
		return { ...base, hint: serverHint, exitCode: EXIT.conflict };
	if (error.status >= 400 && error.status < 500) return { ...base, hint: serverHint, exitCode: EXIT.usage };
	return { ...base, hint: serverHint, exitCode: EXIT.error };
}
