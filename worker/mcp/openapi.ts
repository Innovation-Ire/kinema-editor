// GET /openapi.json: an OpenAPI 3.1 document generated from the operation
// registry (shared/operations.ts) with zod's native JSON Schema output.
// Requests and responses are both exact: the Worker validates requests with
// these schemas, and the tests check every response against them. Named
// schemas (`.meta({ id })`) become components, shared across operations.
import { z } from "zod";
import { SCOPES } from "#shared/api.ts";
import { apiErrorSchema, ERROR_CODE_LIST, ERROR_CODES, type ErrorCode } from "#shared/contract.ts";
import { acceptsIdempotencyKey, OPERATIONS, type Operation, toolName } from "#shared/operations.ts";
import { apiBaseUrl, type Site } from "./site.ts";

type JsonObject = Record<string, unknown>;

/** "/videos/:videoId" -> "/videos/{videoId}". */
export function openApiPath(path: string): string {
	return path.replace(/:([A-Za-z]+)/g, "{$1}");
}

/** Collects named schemas into components, renaming on input/output clashes. */
class Components {
	readonly schemas: Record<string, JsonObject> = {};
	/** Each component's JSON before ref rewriting, to compare definitions. */
	private readonly raw = new Map<string, string>();

	/** JSON Schema for `schema`, with its $defs hoisted into components and refs rewritten. */
	add(schema: z.ZodType, io: "input" | "output"): JsonObject {
		const {
			$schema: _,
			$defs,
			...rest
		} = z.toJSONSchema(schema, {
			io,
			target: "draft-2020-12",
			unrepresentable: "any",
		}) as JsonObject & { $defs?: Record<string, JsonObject> };
		const renames = new Map<string, string>();
		for (const [name, def] of Object.entries($defs ?? {})) {
			renames.set(name, this.place(name, def, io));
		}
		const rewrite = (value: unknown): unknown => {
			if (Array.isArray(value)) return value.map(rewrite);
			if (value === null || typeof value !== "object") return value;
			const out: JsonObject = {};
			for (const [key, child] of Object.entries(value)) {
				if (key === "$ref" && typeof child === "string" && child.startsWith("#/$defs/")) {
					const name = child.slice("#/$defs/".length);
					out[key] = `#/components/schemas/${renames.get(name) ?? name}`;
				} else out[key] = rewrite(child);
			}
			return out;
		};
		for (const [name, finalName] of renames) {
			this.schemas[finalName] = rewrite($defs?.[name]) as JsonObject;
		}
		return rewrite(rest) as JsonObject;
	}

	private place(name: string, def: JsonObject, io: "input" | "output"): string {
		const json = JSON.stringify(def);
		const candidates = io === "input" ? [name, `${name}Input`] : [name, `${name}Output`];
		for (const candidate of candidates) {
			const existing = this.raw.get(candidate);
			if (existing === undefined) {
				this.raw.set(candidate, json);
				this.schemas[candidate] = def;
				return candidate;
			}
			if (existing === json) return candidate;
		}
		throw new Error(`openapi: schema ${name} has conflicting definitions`);
	}
}

/** Request-side JSON Schema (defaults make fields optional), $defs inlined. For tests and tools. */
export function requestJsonSchema(schema: z.ZodType): JsonObject {
	const { $schema: _, ...rest } = z.toJSONSchema(schema, {
		io: "input",
		target: "draft-2020-12",
		unrepresentable: "any",
	});
	return rest as JsonObject;
}

const COMMON_ERRORS: Partial<Record<number, string>> = {
	400: "The request is malformed: invalid_body, invalid_query, invalid_cursor, invalid_expand or a field-specific code.",
	401: "No or bad credentials: unauthenticated, invalid_api_key, api_key_expired or api_key_revoked.",
	403: "Not allowed: insufficient_scope (details.missingScopes), outside_key_constraints, ip_not_allowed, forbidden.",
	404: "not_found: it doesn't exist or is outside what this key can see.",
	429: "rate_limited: wait Retry-After seconds.",
};

function errorResponses(op: Operation): JsonObject {
	const byStatus = new Map<number, ErrorCode[]>();
	for (const code of op.errors ?? []) {
		const { status } = ERROR_CODES[code];
		byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
	}
	for (const status of [400, 401, 403, 404, 429]) if (!byStatus.has(status)) byStatus.set(status, []);
	if (op.ifMatch && !byStatus.has(412)) byStatus.set(412, ["precondition_failed"]);
	const out: JsonObject = {};
	for (const [status, codes] of [...byStatus.entries()].sort(([a], [b]) => a - b)) {
		const specific = codes.map((c) => `\`${c}\` (${ERROR_CODES[c].hint})`).join("; ");
		out[String(status)] = {
			description: [COMMON_ERRORS[status], specific].filter(Boolean).join(" Also: ") || "Error.",
			content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
		};
	}
	return out;
}

function exampleMap(op: Operation, pick: (e: Operation["examples"][number]) => unknown, status?: number) {
	const entries = op.examples
		.map((example, i) => ({ example, i }))
		.filter(({ example }) => (status === undefined ? true : example.response.status === status))
		.map(({ example, i }) => [
			`example${i + 1}`,
			{ ...(example.title ? { summary: example.title } : {}), value: pick(example) },
		])
		.filter(([, v]) => (v as { value: unknown }).value !== undefined);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function buildOpenApiDocument(site: Site): JsonObject {
	const components = new Components();
	components.schemas.Error = components.add(apiErrorSchema, "output");
	const paths: Record<string, Record<string, JsonObject>> = {};
	for (const op of OPERATIONS as readonly Operation[]) {
		const parameters: JsonObject[] = [];
		for (const [name, field] of Object.entries(op.params?.shape ?? {})) {
			const json = components.add(field as z.ZodType, "input");
			parameters.push({ name, in: "path", required: true, description: json.description, schema: json });
		}
		for (const [name, field] of Object.entries(op.query?.shape ?? {})) {
			const json = components.add(field as z.ZodType, "input");
			parameters.push({
				name,
				in: "query",
				required: !(field as z.ZodType).safeParse(undefined).success,
				description: json.description,
				schema: json,
			});
		}
		if (acceptsIdempotencyKey(op)) parameters.push({ $ref: "#/components/parameters/IdempotencyKey" });
		if (op.ifMatch) parameters.push({ $ref: "#/components/parameters/IfMatch" });

		const role =
			op.minRole === "admin"
				? " The caller must be an admin."
				: op.minRole === "member"
					? " The caller must be a member or admin."
					: "";
		const scope = op.scope ? `Scope: \`${op.scope}\`.` : "Needs no scope (any valid key).";
		const content: JsonObject = {
			"application/json": {
				schema: components.add(op.response, "output"),
				...(exampleMap(op, (e) => e.response.body, op.status)
					? { examples: exampleMap(op, (e) => e.response.body, op.status) }
					: {}),
			},
		};
		for (const type of op.alsoReturns ?? []) content[type] = { schema: { type: "string" } };
		const operation: JsonObject = {
			operationId: op.id,
			summary: op.summary,
			description: `${op.description}\n\n${scope}${role}`,
			tags: [op.id.split(".")[0]],
			security: [{ apiKey: op.scope ? [op.scope] : [] }],
			"x-kinema-scope": op.scope,
			"x-kinema-access": op.access,
			...(op.minRole ? { "x-kinema-min-role": op.minRole } : {}),
			...(op.expand ? { "x-kinema-expand": op.expand } : {}),
			...(op.events.length > 0 ? { "x-kinema-events": op.events } : {}),
			...(op.bodyScopes ? { "x-kinema-body-scopes": op.bodyScopes } : {}),
			...(op.mcp === false ? { "x-kinema-mcp": false } : { "x-mcp-tool": toolName(op.id) }),
			parameters,
			responses: { [String(op.status)]: { description: op.summary, content }, ...errorResponses(op) },
		};
		if (op.body) {
			const examples = exampleMap(op, (e) => e.body);
			operation.requestBody = {
				required: true,
				content: {
					"application/json": {
						schema: components.add(op.body, "input"),
						...(examples ? { examples } : {}),
					},
				},
			};
		} else if (op.rawBody) {
			operation.requestBody = {
				required: true,
				description: op.rawBody.description,
				content: { [op.rawBody.contentType]: { schema: { type: "string", format: "binary" } } },
			};
		}
		const path = openApiPath(op.path);
		paths[path] ??= {};
		paths[path][op.method.toLowerCase()] = operation;
	}

	return {
		openapi: "3.1.0",
		info: {
			title: "Kinema API",
			version: "2",
			description: `Kinema's video review API. Everything the web app does, an API key can do, limited by its scopes and constraints. Agent guide: ${site.apiOrigin}/docs.md and ${site.apiOrigin}/llms.txt. MCP server: ${site.apiOrigin}/mcp. Error codes: ${ERROR_CODE_LIST.join(", ")}.`,
		},
		servers: [{ url: apiBaseUrl(site) }],
		security: [{ apiKey: [] }],
		tags: [...new Set((OPERATIONS as readonly Operation[]).map((op) => op.id.split(".")[0]))].map((name) => ({
			name,
		})),
		paths,
		components: {
			securitySchemes: {
				apiKey: {
					type: "http",
					scheme: "bearer",
					bearerFormat: "knm_…",
					description: `API key in \`Authorization: Bearer knm_...\`. Each operation needs at most one scope (x-kinema-scope): ${SCOPES.join(", ")}.`,
				},
			},
			parameters: {
				IdempotencyKey: {
					name: "Idempotency-Key",
					in: "header",
					required: false,
					description:
						"Any unique string (a UUID). A retry with the same key within 24 hours returns the first response instead of repeating the write; reusing it for a different request is 409 idempotency_conflict.",
					schema: { type: "string", maxLength: 255 },
				},
				IfMatch: {
					name: "If-Match",
					in: "header",
					required: false,
					description:
						"The etag you last read (the resource's etag field or ETag header). If it changed since, the write fails with 412 precondition_failed and changes nothing.",
					schema: { type: "string" },
				},
			},
			schemas: components.schemas,
		},
	};
}
