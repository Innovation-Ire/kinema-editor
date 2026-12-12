// Per-request state shared by every MCP tool: the caller, its effective
// scopes, and a typed way to call /api as the caller.
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { Scope } from "#shared/api.ts";
import type { HttpMethod } from "#shared/operations.ts";
import {
	type ApiCallOptions,
	type ApiResult,
	callApi,
	describeApiError,
	type McpCaller,
} from "./internal-api.ts";

export type ToolContext = {
	caller: McpCaller;
	scopes: ReadonlySet<Scope>;
	can: (...scopes: Scope[]) => boolean;
	api: <T = unknown>(method: HttpMethod, path: string, options?: ApiCallOptions) => Promise<ApiResult<T>>;
	get: <T = unknown>(path: string, query?: ApiCallOptions["query"]) => Promise<ApiResult<T>>;
};

export function createToolContext(caller: McpCaller): ToolContext {
	const scopes = new Set<Scope>(caller.whoami.effectiveScopes);
	const api: ToolContext["api"] = (method, path, options) => callApi(caller, method, path, options);
	return {
		caller,
		scopes,
		can: (...needed) => needed.every((scope) => scopes.has(scope)),
		api,
		get: (path, query) => api("GET", path, { query }),
	};
}

/** Compact JSON as text, plus the same object as structuredContent. */
export function jsonResult(data: unknown, extra: CallToolResult["content"] = []): CallToolResult {
	const structured =
		data !== null && typeof data === "object" && !Array.isArray(data)
			? (data as Record<string, unknown>)
			: { result: data };
	return {
		content: [{ type: "text", text: JSON.stringify(structured) }, ...extra],
		structuredContent: structured,
	};
}

/**
 * Compact JSON as text only. For tools without an outputSchema: a copy in
 * structuredContent would double what the client receives for nothing.
 */
export function textResult(data: unknown, extra: CallToolResult["content"] = []): CallToolResult {
	return { content: [{ type: "text", text: JSON.stringify(data) }, ...extra] };
}

/** A tool error the model can read and act on. */
export function errorResult(message: string, details?: Record<string, unknown>): CallToolResult {
	return {
		isError: true,
		content: [{ type: "text", text: message }],
		...(details ? { structuredContent: details } : {}),
	};
}

/** An /api error as a tool error: "<status> <code>: <message>". */
export function apiErrorResult(result: Extract<ApiResult, { ok: false }>): CallToolResult {
	return errorResult(describeApiError(result), {
		error: { ...result.error, status: result.status, retryAfter: result.retryAfter },
	});
}
