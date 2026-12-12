// The lean MCP surface's generic tools: `api` runs any registry operation the
// key may use, by id, and `api_schema` returns an operation's full input
// schema on demand. Together with the composite tools (agent-tools.ts) they
// replace one tool per operation: the tool list an agent pays for at the start
// of every session stays a few thousand tokens however large the API grows.
//
// `api` goes through runOperation, the same path the per-operation tools take
// (apps/worker/mcp/operation-tools.ts), so scopes, key constraints, idempotency and
// the audit log apply exactly as over HTTP.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { OPERATIONS, type Operation } from "#shared/operations.ts";
import { errorResult, type ToolContext, textResult } from "./context.ts";
import type { ApiCallOptions } from "./internal-api.ts";
import {
	MCP_OPERATIONS,
	type OperationInput,
	operationGet,
	operationInput,
	runOperation,
} from "./operation-tools.ts";

/**
 * Defaults applied to `api` calls (only when the agent didn't pass the field).
 * Agents pay for every byte they read; the web app asks for full objects.
 */
const AGENT_DEFAULTS: Record<string, Record<string, unknown>> = {
	"search.query": { view: "compact" },
};

/** An `api` call's args for its operation, with the agent defaults, validated against the operation's input. */
function parseOperationArgs(
	op: Operation,
	input: OperationInput,
	args: Record<string, unknown> | undefined,
	idempotencyKey: string | undefined,
	ifMatch: string | undefined,
) {
	const given = { ...AGENT_DEFAULTS[op.id], ...(args ?? {}) };
	return input.schema.safeParse({ ...given, idempotencyKey, ifMatch });
}

/**
 * The GET an `api` call makes with these arguments (before the SDK validated
 * them), or null: /mcp sends it first to authenticate (apps/worker/mcp/routes.ts).
 * Scopes aren't known yet, so a call the key can't make is sent too; the API
 * refuses it as it would the tool, and the tool never asks for the result.
 */
export function apiToolGet(toolArgs: unknown): { path: string; query: ApiCallOptions["query"] } | null {
	if (!toolArgs || typeof toolArgs !== "object") return null;
	const { op: id, args, idempotencyKey, ifMatch } = toolArgs as Record<string, unknown>;
	const op = MCP_OPERATIONS.find((candidate) => candidate.id === id);
	if (!op || op.method !== "GET") return null;
	if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) return null;
	if (idempotencyKey !== undefined && typeof idempotencyKey !== "string") return null;
	if (ifMatch !== undefined && typeof ifMatch !== "string") return null;
	const input = operationInput(op);
	const parsed = parseOperationArgs(
		op,
		input,
		args as Record<string, unknown> | undefined,
		idempotencyKey,
		ifMatch,
	);
	return parsed.success ? operationGet(op, input, parsed.data as Record<string, unknown>) : null;
}

/** The operations a caller's effective scopes allow, in registry order. */
export function allowedOperations(context: ToolContext): Operation[] {
	return MCP_OPERATIONS.filter((op) => op.scope === null || context.scopes.has(op.scope));
}

function isOptional(field: z.ZodType): boolean {
	return field.safeParse(undefined).success;
}

/** The registry is static: each operation's signature is computed once per isolate. */
const signatures = new WeakMap<Operation, string>();

/** `comments.create(videoId, text, parentId?, …)`: the op id and its argument names, required first. */
export function signature(op: Operation): string {
	let known = signatures.get(op);
	if (!known) {
		known = computeSignature(op);
		signatures.set(op, known);
	}
	return known;
}

/** A small enum's values (at most 4, not a boolean spelled as strings), so the index can show them. */
function smallEnum(field: z.ZodType): readonly string[] | null {
	let type: unknown = field;
	for (let i = 0; i < 5 && type; i++) {
		if (type instanceof z.ZodEnum) {
			const values = type.options.map(String);
			return values.length <= 4 && !values.includes("true") ? values : null;
		}
		type = (type as { def?: { innerType?: unknown } }).def?.innerType;
	}
	return null;
}

function computeSignature(op: Operation): string {
	const input = operationInput(op);
	const shape = input.schema.shape as Record<string, z.ZodType>;
	const names = Object.keys(shape).filter((k) => k !== "idempotencyKey" && k !== "ifMatch");
	const arg = (k: string, optional: boolean) => {
		const values = smallEnum(shape[k] as z.ZodType);
		return `${k}${optional ? "?" : ""}${values ? `:${values.join("|")}` : ""}`;
	};
	const required = names.filter((k) => !isOptional(shape[k] as z.ZodType)).map((k) => arg(k, false));
	const optional = names.filter((k) => isOptional(shape[k] as z.ZodType)).map((k) => arg(k, true));
	return `${op.id}(${[...required, ...optional].join(", ")})`;
}

/** One line per operation: signature and summary. */
export function operationIndex(ops: readonly Operation[]): string {
	return ops.map((op) => `${signature(op)} ${op.summary}`).join("\n");
}

type Json = Record<string, unknown>;

/** A nested field whose schema is longer than this (JSON characters) is listed by its field names only. */
const COLLAPSE_CHARS = 1600;

/** The object schema inside a node: itself, its items, or the object branch of an anyOf. */
function objectPart(node: Json): Json | null {
	if (node.properties) return node;
	if (node.items && typeof node.items === "object") return objectPart(node.items as Json);
	for (const branch of (node.anyOf as Json[] | undefined) ?? []) {
		const found = objectPart(branch);
		if (found) return found;
	}
	return null;
}

function collapse(node: Json): Json {
	const inner = objectPart(node);
	if (!inner) return node;
	const required = new Set((inner.required as string[] | undefined) ?? []);
	const fields = Object.keys(inner.properties as Json).map((k) => (required.has(k) ? k : `${k}?`));
	const type =
		node.type ?? (node.anyOf ? (node.anyOf as Json[]).map((b) => b.type).filter(Boolean) : "object");
	const shape = node.items ? "array of objects" : "object";
	return {
		type,
		description:
			`${node.description ? `${String(node.description).replace(/\.?$/, ".")} ` : ""}` +
			`An ${shape} with fields ${fields.join(", ")}. Call api_schema with full: true for their types.`,
	};
}

/**
 * The args schema an agent needs to call an operation: without the headers the
 * api tool takes itself (idempotencyKey, ifMatch), without JSON Schema's integer
 * bounds noise, and with large nested objects (a drawing, camera metadata)
 * listed by their field names until asked for in full.
 */
export function compactArgsSchema(schema: Json): Json {
	const walk = (node: unknown, depth: number): unknown => {
		if (Array.isArray(node)) return node.map((n) => walk(n, depth));
		if (!node || typeof node !== "object") return node;
		const out: Json = {};
		for (const [key, value] of Object.entries(node as Json)) {
			if ((key === "maximum" || key === "minimum") && Math.abs(value as number) === Number.MAX_SAFE_INTEGER)
				continue;
			if (key === "properties" || key === "$defs") {
				const fields: Json = {};
				for (const [name, field] of Object.entries(value as Json)) {
					if (depth === 0 && (name === "idempotencyKey" || name === "ifMatch")) continue;
					fields[name] = walk(field, depth + 1);
				}
				out[key] = fields;
			} else out[key] = walk(value, depth);
		}
		if (depth === 0 && Array.isArray(out.required))
			out.required = (out.required as string[]).filter((k) => k !== "idempotencyKey" && k !== "ifMatch");
		return depth > 0 && JSON.stringify(out).length > COLLAPSE_CHARS ? collapse(out) : out;
	};
	return walk(schema, 0) as Json;
}

/** The value without null fields (at any depth): an agent reads a missing field as null, and pays for every byte. */
export function withoutNulls(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutNulls);
	if (!value || typeof value !== "object") return value;
	const out: Json = {};
	for (const [key, field] of Object.entries(value as Json))
		if (field !== null) out[key] = withoutNulls(field);
	return out;
}

function closest(id: string, ops: readonly Operation[]): string[] {
	const [area] = id.split(".");
	return ops
		.filter((op) => op.id.startsWith(`${area}.`) || op.id.includes(id))
		.slice(0, 8)
		.map((op) => op.id);
}

export function registerApiTools(server: McpServer, context: ToolContext): string[] {
	const ops = allowedOperations(context);
	if (ops.length === 0) return [];
	const byId = new Map(ops.map((op) => [op.id, op]));
	const readOnly = ops.every((op) => op.method === "GET");
	// The one-request upload isn't a tool (bytes never pass through MCP), so the index can't show it.
	const put = (OPERATIONS as readonly Operation[]).find((op) => op.id === "files.put");
	const putHint =
		put?.scope && context.scopes.has(put.scope)
			? `\nNot a tool, plain HTTP: ${put.summary}: PUT ${context.caller.site.apiOrigin}/api/videos/{videoId}/files/source (or proxy) with the bytes as the body and your key as Bearer; returns {video}. Bigger files: uploads.start.`
			: "";

	server.registerTool(
		"api",
		{
			title: "Call any API operation",
			description: `Call a Kinema API operation by id, as the HTTP API would (same scopes, errors and results). args holds its path, query and body fields in one object; names ending in ? are optional. Lists return {data, nextCursor}: pass nextCursor as cursor. Results leave out null fields (the last page has no nextCursor). For field types and enums call api_schema. Operations your key can use:\n${operationIndex(ops)}${putHint}`,
			inputSchema: z.object({
				op: z.string().min(1).describe("Operation id from the list, e.g. comments.create."),
				args: z
					.record(z.string(), z.unknown())
					.optional()
					.describe("Path, query and body fields in one object."),
				idempotencyKey: z.string().min(1).max(255).optional().describe("Writes: reuse when retrying."),
				ifMatch: z.string().min(1).max(100).optional().describe("PATCH: the etag you read."),
			}),
			annotations: {
				title: "Call any API operation",
				readOnlyHint: readOnly,
				destructiveHint: !readOnly,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ op: id, args, idempotencyKey, ifMatch }) => {
			const op = byId.get(id);
			if (!op) {
				const near = closest(id, ops);
				return errorResult(
					`Unknown or not allowed operation "${id}".${near.length ? ` Did you mean: ${near.join(", ")}?` : ""} The api tool's description lists the operations your key can use.`,
				);
			}
			const input = operationInput(op);
			const parsed = parseOperationArgs(op, input, args, idempotencyKey, ifMatch);
			if (!parsed.success) {
				const issues = parsed.error.issues
					.slice(0, 5)
					.map((i) => `${i.path.map(String).join(".") || "args"}: ${i.message}`)
					.join("; ");
				return errorResult(
					`Invalid args for ${op.id}: ${issues}. Call api_schema with ops ["${op.id}"] for its fields.`,
				);
			}
			const result = await runOperation(context, op, input, parsed.data as Record<string, unknown>, false);
			const first = result.content[0];
			if (result.isError || first?.type !== "text") return result;
			return textResult(withoutNulls(JSON.parse(first.text)), result.content.slice(1));
		},
	);

	server.registerTool(
		"api_schema",
		{
			title: "Operation schemas",
			description:
				"Full description and JSON Schema of the args for one or more api operations: field types, enums, units and defaults.",
			inputSchema: z.object({
				ops: z.array(z.string().min(1)).min(1).max(10).describe('Operation ids, e.g. ["videos.list"].'),
				full: z.boolean().optional().describe("Also expand large nested objects. Default false."),
			}),
			annotations: {
				title: "Operation schemas",
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ ops: ids, full }) => {
			const out = ids.map((id) => {
				const op = byId.get(id);
				if (!op) return { op: id, error: "unknown or not allowed for this key" };
				const { $schema: _, ...schema } = z.toJSONSchema(operationInput(op).schema, {
					unrepresentable: "any",
					io: "input",
				}) as Record<string, unknown>;
				const args = full ? schema : compactArgsSchema(schema);
				return {
					op: op.id,
					call: `${op.method} /api${op.path}`,
					summary: op.summary,
					description: op.description,
					scope: op.scope,
					...(AGENT_DEFAULTS[op.id] ? { mcpDefaults: AGENT_DEFAULTS[op.id] } : {}),
					args,
				};
			});
			return textResult({ schemas: out });
		},
	);
	return ["api", "api_schema"];
}
