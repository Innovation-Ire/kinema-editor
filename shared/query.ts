// Query-string building blocks shared by the operation registry and the
// Worker. Query values arrive as text; these schemas coerce them, so the same
// schema validates the request and documents it (OpenAPI shows the logical
// type: integer, boolean, enum).

import { z } from "zod";
import { lazySchema } from "./lazy.ts";

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

/** `limit` and `cursor`, on every list. */
export const pageQuery = {
	limit: lazySchema(() =>
		z.coerce
			.number()
			.int()
			.min(1)
			.max(MAX_PAGE_SIZE)
			.default(DEFAULT_PAGE_SIZE)
			.describe(`Items per page, 1 to ${MAX_PAGE_SIZE}. Default ${DEFAULT_PAGE_SIZE}.`),
	),
	cursor: lazySchema(() =>
		z
			.string()
			.min(1)
			.max(1000)
			.optional()
			.describe("nextCursor from the previous page. Omit for the first page."),
	),
};

/**
 * "true"/"false"/"1"/"0" -> boolean. A JSON boolean is accepted too, so the
 * same schema works for MCP tool input (JSON) and query strings (text).
 */
export const boolParam = lazySchema(() =>
	z.union([z.boolean(), z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1")]),
);

export const dryRunQuery = {
	dryRun: lazySchema(() =>
		boolParam
			.optional()
			.describe("true: change nothing and return what would be deleted (ids, counts, bytes)."),
	),
};

/** `expand=a,b`: a comma list drawn from `values`. Unknown values are 400 invalid_expand. */
export function expandParam<const T extends readonly [string, ...string[]]>(values: T) {
	return z
		.string()
		.max(500)
		.optional()
		.describe(`Comma-separated related objects to inline: ${values.join(", ")}.`)
		.meta({ "x-kinema-expand": [...values] });
}

/** Comma list of enum values, e.g. `kind=cut,raw`. Parsed by the Worker. */
export function enumListParam<const T extends readonly [string, ...string[]]>(values: T, what: string) {
	return z
		.string()
		.max(500)
		.optional()
		.describe(`${what}: one or more of ${values.join(", ")}, comma-separated.`);
}

/** Comma list of ids, e.g. `ids=a,b,c`. */
export function idListParam(what: string, max = 100) {
	return z
		.string()
		.max(max * 64)
		.optional()
		.describe(`${what}: comma-separated ids, at most ${max}.`);
}

/** Epoch milliseconds in a query string. */
export const epochMsParam = lazySchema(() => z.coerce.number().int().min(0));

/** Splits a comma list, trimming and dropping empties. */
export function splitList(value: string | undefined): string[] {
	if (!value) return [];
	return [
		...new Set(
			value
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean),
		),
	];
}
