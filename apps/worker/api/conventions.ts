// The API's cross-cutting conventions, in one place so every router applies
// them the same way: query parsing against the registry's schemas, opaque
// cursors and the `{ data, nextCursor }` envelope, `expand=`, `dryRun=`,
// etags and If-Match.
import type { Context } from "hono";
import type { z } from "zod";
import type { ListResponse } from "#shared/contract.ts";
import { operationById } from "#shared/operations.ts";
import { splitList } from "#shared/query.ts";
import { type AppEnv, apiError } from "../http.ts";

// ---------------------------------------------------------------------------
// Query strings

/** Every query parameter as text; a repeated parameter keeps its last value. */
function rawQuery(c: Context<AppEnv>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of new URL(c.req.url).searchParams) out[key] = value;
	return out;
}

/** Parses the query string with a schema (usually the registry's `op.query`); 400 invalid_query. */
export function parseQuery<S extends z.ZodType>(c: Context<AppEnv>, schema: S): z.output<S> {
	const result = schema.safeParse(rawQuery(c));
	if (!result.success) {
		const issue = result.error.issues[0];
		const where = issue && issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
		apiError(400, "invalid_query", `${where}${issue?.message ?? "Invalid query."}`);
	}
	return result.data;
}

/** The registry's query schema for an operation id. Throws (a bug) if it has none. */
export function operationQuery(id: string): z.ZodObject {
	const schema = operationById(id)?.query;
	if (!schema) throw new Error(`operation ${id} has no query schema`);
	return schema;
}

// ---------------------------------------------------------------------------
// Cursors: opaque base64url JSON. Lists use offsets ({ o }) unless they need
// a stable keyset (events and audit use ids).

export type Cursor = { o: number } | Record<string, unknown>;

export function encodeCursor(value: Record<string, unknown>): string {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string | undefined): Record<string, unknown> | null {
	if (!cursor) return null;
	try {
		const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
		const binary = atob(base64);
		const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
		const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch {
		// fall through
	}
	apiError(400, "invalid_cursor", "The cursor is not one this API returned.");
}

/** The offset a cursor carries (0 without a cursor). */
export function cursorOffset(cursor: string | undefined): number {
	const value = decodeCursor(cursor);
	if (!value) return 0;
	const o = value.o;
	if (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0) {
		apiError(400, "invalid_cursor", "The cursor is not one this API returned.");
	}
	return o;
}

/**
 * One page from rows fetched with `LIMIT limit + 1 OFFSET offset`: the extra
 * row only says whether there is a next page.
 */
export function offsetPage<T>(rows: readonly T[], limit: number, offset: number): ListResponse<T> {
	const data = rows.slice(0, limit);
	return { data, nextCursor: rows.length > limit ? encodeCursor({ o: offset + limit }) : null };
}

// ---------------------------------------------------------------------------
// expand=

/** The requested expansions, each one of `allowed`; 400 invalid_expand otherwise. */
export function parseExpand<const T extends string>(
	value: string | undefined,
	allowed: readonly T[],
): Set<T> {
	const wanted = splitList(value);
	const unknown = wanted.find((w) => !(allowed as readonly string[]).includes(w));
	if (unknown) {
		apiError(400, "invalid_expand", `Unknown expand value "${unknown}". Use: ${allowed.join(", ")}.`);
	}
	return new Set(wanted as T[]);
}

/** Inlined lists are capped; `truncated` says there is more. Fetch cap + 1 rows and pass them here. */
export function inline<T>(rows: readonly T[], cap: number): { data: T[]; truncated: boolean } {
	return { data: rows.slice(0, cap), truncated: rows.length > cap };
}

// ---------------------------------------------------------------------------
// dryRun

export function isDryRun(c: Context<AppEnv>): boolean {
	const value = c.req.query("dryRun");
	if (value === undefined || value === "" || value === "false" || value === "0") return false;
	if (value === "true" || value === "1") return true;
	apiError(400, "invalid_query", "dryRun must be true or false.");
}

// ---------------------------------------------------------------------------
// Etags and If-Match

/** A resource's etag: its updatedAt, as text. */
export function etagOf(updatedAt: number): string {
	return String(updatedAt);
}

/**
 * If the request has If-Match, it must name the resource's current etag
 * (quotes and a W/ prefix are ignored; `*` matches anything). 412 otherwise.
 */
export function checkIfMatch(c: Context<AppEnv>, currentEtag: string): void {
	const header = c.req.header("if-match");
	if (!header) return;
	const tags = header.split(",").map((t) =>
		t
			.trim()
			.replace(/^W\//, "")
			.replace(/^"(.*)"$/, "$1"),
	);
	if (tags.includes("*") || tags.includes(currentEtag)) return;
	apiError(412, "precondition_failed", "The resource changed since you read it.", {
		details: { etag: currentEtag },
	});
}

/** Sets the ETag response header for a single resource. */
export function setEtag(c: Context<AppEnv>, etag: string): void {
	c.header("ETag", `"${etag}"`);
}
