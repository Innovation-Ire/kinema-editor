// One MCP tool per API operation, generated from the registry
// (shared/operations.ts). Each tool calls its real /api route in-process, so
// auth, scopes, key constraints, idempotency and the audit log apply exactly
// as they do over HTTP.
import type { McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import { lazySchema } from "#shared/lazy.ts";
import { acceptsIdempotencyKey, OPERATIONS, type Operation, toolName } from "#shared/operations.ts";
import { apiErrorResult, errorResult, jsonResult, type ToolContext, textResult } from "./context.ts";
import { type ApiCallOptions, fillPath } from "./internal-api.ts";

/** Operations exposed as MCP tools (everything except sockets, streams and binary uploads). */
export const MCP_OPERATIONS: readonly Operation[] = (OPERATIONS as readonly Operation[]).filter(
	(op) => op.mcp !== false,
);

const IDEMPOTENCY_KEY = lazySchema(() =>
	z
		.string()
		.min(1)
		.max(255)
		.describe(
			"Optional Idempotency-Key. Reuse the same value when retrying so the write happens once (kept 24 hours).",
		),
);

const IF_MATCH = lazySchema(() =>
	z
		.string()
		.min(1)
		.max(100)
		.describe(
			"Optional If-Match: the etag you last read. The write fails with 412 precondition_failed if someone changed it since.",
		),
);

/** POSTs that invalidate something, so clients should confirm them like deletes. */
const DESTRUCTIVE_POSTS = new Set<string>(["keys.rotate", "webhooks.rotate_secret"]);

export type OperationInput = {
	schema: z.ZodObject;
	paramKeys: string[];
	queryKeys: string[];
	/** Body field names when the body is flattened into the input; null when it sits under `body`. */
	bodyKeys: string[] | null;
	hasBody: boolean;
	acceptsIdempotencyKey: boolean;
	acceptsIfMatch: boolean;
};

/**
 * The tool's input: path params, query fields and body fields in one object.
 * An object body is flattened into it; any other body (or one whose field
 * names clash with a param or query field) goes under `body`. The reserved
 * names idempotencyKey and ifMatch carry the headers.
 */
export function operationInput(op: Operation): OperationInput {
	const shape: Record<string, z.ZodType> = {};
	const paramKeys: string[] = [];
	const queryKeys: string[] = [];
	const add = (source: Record<string, z.ZodType>, keys: string[]) => {
		for (const [key, field] of Object.entries(source)) {
			if (key in shape) throw new Error(`${op.id}: input field "${key}" appears twice`);
			shape[key] = field;
			keys.push(key);
		}
	};
	add((op.params?.shape ?? {}) as Record<string, z.ZodType>, paramKeys);
	add((op.query?.shape ?? {}) as Record<string, z.ZodType>, queryKeys);
	let bodyKeys: string[] | null = null;
	if (op.body) {
		const bodyShape = op.body instanceof z.ZodObject ? (op.body.shape as Record<string, z.ZodType>) : null;
		const reserved = ["body", "idempotencyKey", "ifMatch"];
		const clashes = bodyShape && Object.keys(bodyShape).some((k) => k in shape || reserved.includes(k));
		if (bodyShape && !clashes) {
			bodyKeys = [];
			add(bodyShape, bodyKeys);
		} else {
			if ("body" in shape) throw new Error(`${op.id}: input field "body" is reserved`);
			shape.body = op.body.describe(op.body.description ?? "The request body.");
		}
	}
	const idempotent = acceptsIdempotencyKey(op);
	if (idempotent) {
		if ("idempotencyKey" in shape) throw new Error(`${op.id}: input field "idempotencyKey" is reserved`);
		shape.idempotencyKey = IDEMPOTENCY_KEY.optional();
	}
	if (op.ifMatch) {
		if ("ifMatch" in shape) throw new Error(`${op.id}: input field "ifMatch" is reserved`);
		shape.ifMatch = IF_MATCH.optional();
	}
	return {
		schema: z.object(shape),
		paramKeys,
		queryKeys,
		bodyKeys,
		hasBody: op.body !== undefined,
		acceptsIdempotencyKey: idempotent,
		acceptsIfMatch: op.ifMatch === true,
	};
}

/** When a composite tool (apps/worker/mcp/agent-tools.ts) is the better choice. */
const PREFER: Record<string, string> = {
	"whoami.get":
		"For a first look at everything, kinema_overview returns this plus folders and recent videos.",
	"team.get": "kinema_overview also returns the members and recent videos.",
	"folders.list": "kinema_overview lists the top-level folders with their counts in one call.",
	"videos.get": "To also see frames and read the transcript, use watch_video.",
	"videos.create": "To upload a local file, call upload_instructions first (or use the kinema CLI).",
	"uploads.start": "For a local file, upload_instructions gives the whole sequence with byte ranges.",
	"uploads.complete": "Then wait_for_video_ready until it plays.",
	"files.import": "Then wait_for_video_ready until it plays.",
	"media.frames":
		"watch_video returns frames as images with metadata and the transcript; comment_context shows the frame at a comment.",
	"media.transcript": "watch_video includes the transcript with [m:ss] timestamps.",
	"comments.list":
		"review_summary groups one cut's threads by timestamp; comment_context explains one comment with its frame.",
	"comments.get": "comment_context adds the frame (with any drawing on it) and the transcript around it.",
	"events.list": "To wait for one video to finish processing, wait_for_video_ready is simpler.",
};

export function toolDescription(op: Operation): string {
	const role =
		op.minRole === "admin"
			? " Admins only."
			: op.minRole === "member"
				? " Members and admins, not viewers."
				: "";
	const scope = op.scope ? ` Needs scope ${op.scope}.` : " Needs no scope.";
	const prefer = PREFER[op.id] ? ` ${PREFER[op.id]}` : "";
	return `${op.summary}. ${op.description}${prefer} Calls ${op.method} /api${op.path}.${scope}${role}`;
}

export function toolAnnotations(op: Operation): ToolAnnotations {
	const readOnly = op.method === "GET";
	return {
		title: op.summary,
		readOnlyHint: readOnly,
		destructiveHint: op.method === "DELETE" || DESTRUCTIVE_POSTS.has(op.id),
		idempotentHint: readOnly || op.method === "PUT" || op.method === "PATCH" || op.method === "DELETE",
		openWorldHint: op.id === "files.import",
	};
}

function pick(args: Record<string, unknown>, keys: string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of keys) if (args[key] !== undefined) out[key] = args[key];
	return out;
}

/** The /api request for an operation's parsed args: the path filled in, query and body split. Throws if a path parameter is missing. */
function operationRequest(
	op: Operation,
	input: OperationInput,
	args: Record<string, unknown>,
): { path: string; options: ApiCallOptions } {
	const path = fillPath(op.path, pick(args, input.paramKeys));
	const query = pick(args, input.queryKeys) as Record<string, string | number | boolean>;
	const body = !input.hasBody ? undefined : input.bodyKeys ? pick(args, input.bodyKeys) : args.body;
	return {
		path,
		options: {
			query,
			body,
			idempotencyKey: typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
			ifMatch: typeof args.ifMatch === "string" ? args.ifMatch : undefined,
		},
	};
}

/**
 * The GET a call to this operation makes, from its parsed args alone, or null
 * (not a GET, or the args can't make a request). /mcp sends it first to
 * authenticate (apps/worker/mcp/routes.ts).
 */
export function operationGet(
	op: Operation,
	input: OperationInput,
	args: Record<string, unknown>,
): { path: string; query: ApiCallOptions["query"] } | null {
	if (op.method !== "GET") return null;
	try {
		const { path, options } = operationRequest(op, input, args);
		return { path, query: options.query };
	} catch {
		return null;
	}
}

/** The GET the per-operation tool `name` makes with these arguments (before the SDK validated them), or null. */
export function operationToolGet(
	name: string,
	args: unknown,
): { path: string; query: ApiCallOptions["query"] } | null {
	const op = MCP_OPERATIONS.find((candidate) => toolName(candidate.id) === name);
	if (!op || op.method !== "GET") return null;
	const input = operationInput(op);
	const parsed = input.schema.safeParse(args ?? {});
	return parsed.success ? operationGet(op, input, parsed.data as Record<string, unknown>) : null;
}

/** Runs one operation as the caller: fills the path, splits query and body, maps errors. */
export async function runOperation(
	context: ToolContext,
	op: Operation,
	input: OperationInput,
	args: Record<string, unknown>,
	/** Also return the result as structuredContent (tools with an outputSchema need it). */
	structured = true,
) {
	let request: ReturnType<typeof operationRequest>;
	try {
		request = operationRequest(op, input, args);
	} catch (error) {
		return errorResult(String(error instanceof Error ? error.message : error));
	}
	const result = await context.api(op.method, request.path, request.options);
	if (!result.ok) return apiErrorResult(result);
	return structured ? jsonResult(result.data) : textResult(result.data);
}

/** Registers a tool for every operation the caller's effective scopes allow. */
export function registerOperationTools(server: McpServer, context: ToolContext): string[] {
	const names: string[] = [];
	for (const op of MCP_OPERATIONS) {
		if (op.scope !== null && !context.scopes.has(op.scope)) continue;
		const input = operationInput(op);
		const name = toolName(op.id);
		// Typed output when the response is always one JSON object (not for text alternatives like VTT).
		const outputSchema = op.response instanceof z.ZodObject && !op.alsoReturns ? op.response : undefined;
		server.registerTool(
			name,
			{
				title: op.summary,
				description: toolDescription(op),
				inputSchema: input.schema,
				...(outputSchema ? { outputSchema } : {}),
				annotations: toolAnnotations(op),
			},
			(args) => runOperation(context, op, input, args as Record<string, unknown>),
		);
		names.push(name);
	}
	return names;
}
