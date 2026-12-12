// POST /api/batch: up to 50 sub-requests, run in order through the whole app
// (apps/worker/api/call-api-as.ts), so each one passes the same middleware as if sent alone:
// authentication, CSRF, scopes and key constraints, the audit log,
// Idempotency-Key and the rate limit. Sub-requests carry the caller's
// credentials and a request id of `<batch request id>.<index>`.
//
// Refused up front (400 invalid_batch, nothing runs): paths that leave /api,
// nested batches, and operations that aren't JSON request/response
// (event streams, sockets, file bodies: the registry's `mcp: false`).
import type { Context } from "hono";
import { Hono } from "hono";
import { type BatchResponse, batchBody } from "#shared/api.ts";
import { type AppEnv, apiError } from "../http.ts";
import { parseBody } from "./access.ts";
import { callApiAs, callContextOf, callerHeaders } from "./call-api-as.ts";
import { matchOperation } from "./enforce.ts";

export const batchRoutes = new Hono<AppEnv>();

type BatchResult = BatchResponse["results"][number];

const SKIPPED: BatchResult = { status: 0, skipped: true, etag: null, body: null };

function invalid(index: number, message: string): never {
	apiError(400, "invalid_batch", `requests.${index}: ${message}`, { details: { index } });
}

/** The sub-request's URL on this host; refuses anything that leaves /api or nests a batch. */
function subRequestUrl(c: Context<AppEnv>, index: number, method: string, path: string): URL {
	const origin = new URL(c.req.url).origin;
	let url: URL;
	try {
		// Concatenated, not resolved: "//host/x" stays a path under /api.
		url = new URL(`${origin}/api${path}`);
	} catch {
		invalid(index, "the path is not a valid URL path.");
	}
	// Dot segments ("/../webhooks/mux") are resolved by the URL parser; check where it ended up.
	if (url.origin !== origin || !url.pathname.startsWith("/api/")) {
		invalid(index, "the path must stay under /api, e.g. /videos/abc.");
	}
	if (url.pathname === "/api/batch" || url.pathname.startsWith("/api/batch/")) {
		invalid(index, "a batch can't contain /batch.");
	}
	const match = matchOperation(method, url.pathname);
	if (match?.op.mcp === false) {
		invalid(
			index,
			`${match.op.id} can't run in a batch (streams, sockets and file bodies need their own request).`,
		);
	}
	return url;
}

/** `"123"` or `W/"123"` -> `123`, the form resources carry as `etag`. */
function unquoteEtag(value: string | null): string | null {
	if (!value) return null;
	return value.replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
}

async function readBody(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

batchRoutes.post("/batch", async (c) => {
	const body = await parseBody(c, batchBody);
	const urls = body.requests.map((item, index) => subRequestUrl(c, index, item.method, item.path));

	const call = callContextOf(c);
	const results: BatchResult[] = [];
	let stopped = false;
	for (const [index, item] of body.requests.entries()) {
		const url = urls[index];
		if (stopped || !url) {
			results.push(SKIPPED);
			continue;
		}
		const headers = callerHeaders(c);
		headers.set("content-type", "application/json");
		headers.set("accept", "application/json");
		headers.set("kinema-request-id", `${c.var.requestId}.${index}`);
		if (item.ifMatch) headers.set("if-match", item.ifMatch);
		if (item.idempotencyKey) headers.set("idempotency-key", item.idempotencyKey);
		const sendsBody = item.body !== undefined && item.method !== "GET" && item.method !== "DELETE";
		const response = await callApiAs(
			call,
			new Request(url, {
				method: item.method,
				headers,
				body: sendsBody ? JSON.stringify(item.body) : undefined,
			}),
		);
		results.push({
			status: response.status,
			skipped: false,
			etag: unquoteEtag(response.headers.get("etag")),
			body: await readBody(response),
		});
		if (body.stopOnError && response.status >= 400) stopped = true;
	}
	return c.json<BatchResponse>({ results });
});
