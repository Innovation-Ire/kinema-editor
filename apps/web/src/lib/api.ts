// Typed fetch wrapper for /api. Every screen uses this; types come from
// shared/contract.ts. Owned by the integrator; extend, don't fork.
import type { ApiError, ListResponse } from "#shared/contract.ts";
import { goToHostLogin, hostMutationHeaders, isStandalone } from "./standalone.ts";

export class ApiRequestError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		/** The server's next step for this error (shared/contract.ts ERROR_CODES). */
		readonly hint: string | null = null,
		readonly details: Record<string, unknown> | null = null,
		readonly requestId: string | null = null,
	) {
		super(message);
	}
}

export type ApiInit = {
	method?: string;
	body?: unknown;
	signal?: AbortSignal;
	/** The resource's etag: the write only happens if nobody changed it since (412 otherwise). */
	ifMatch?: string;
	/** Retrying with the same key returns the first response instead of writing twice. */
	idempotencyKey?: string;
	/** The request outlives the page (a last heartbeat as the tab closes). */
	keepalive?: boolean;
};

export async function api<T>(path: string, init?: ApiInit) {
	const method = init?.method ?? (init?.body === undefined ? "GET" : "POST");
	const headers = await hostMutationHeaders(path, method, init?.signal);
	if (init?.body !== undefined) headers["content-type"] = "application/json";
	if (init?.ifMatch) headers["if-match"] = `"${init.ifMatch}"`;
	if (init?.idempotencyKey) headers["idempotency-key"] = init.idempotencyKey;
	const res = await fetch(path, {
		method,
		headers,
		body: init?.body === undefined ? undefined : JSON.stringify(init.body),
		signal: init?.signal,
		keepalive: init?.keepalive,
		credentials: "same-origin",
		...(isStandalone() ? { redirect: "error" as const } : {}),
	});
	if (!res.ok) {
		if (isStandalone() && res.status === 401) goToHostLogin();
		let code = "http_error";
		let message = `Request failed (${res.status})`;
		let hint: string | null = null;
		let details: Record<string, unknown> | null = null;
		let requestId = res.headers.get("kinema-request-id");
		try {
			const data = (await res.json()) as ApiError;
			code = data.error.code;
			message = data.error.message;
			hint = data.error.hint ?? null;
			details = data.error.details ?? null;
			requestId = data.error.requestId ?? requestId;
		} catch {}
		throw new ApiRequestError(res.status, code, message, hint, details, requestId);
	}
	return (await res.json()) as T;
}

/** `?a=1&b=x` from the defined entries, or "" when there are none. */
export function queryString(params: Record<string, string | number | boolean | null | undefined>) {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null || value === "") continue;
		search.set(key, String(value));
	}
	const text = search.toString();
	return text ? `?${text}` : "";
}

/** 412: someone changed the resource since this tab read it. */
export function isStaleWrite(error: unknown) {
	return error instanceof ApiRequestError && error.status === 412;
}

/** Most pages fetchAll follows before it stops (200 × 50 = 10,000 items). */
const MAX_PAGES = 50;

/**
 * Every item of a `{ data, nextCursor }` list, following cursors. For lists
 * a screen needs whole (a sidebar level, a video's comments); `path` must
 * already carry its own query string or none.
 */
export async function fetchAll<T>(path: string, init?: { signal?: AbortSignal; limit?: number }) {
	const items: T[] = [];
	let cursor: string | null = null;
	const separator = path.includes("?") ? "&" : "?";
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const query: string = queryString({ limit: init?.limit ?? 200, cursor });
		const response: ListResponse<T> = await api<ListResponse<T>>(`${path}${separator}${query.slice(1)}`, {
			signal: init?.signal,
		});
		items.push(...response.data);
		cursor = response.nextCursor;
		if (!cursor) break;
	}
	return items;
}
