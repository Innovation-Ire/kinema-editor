// Every MCP tool's input builds from the registry, and composite and
// generated tool names never collide. (The registry's own completeness checks
// are in registry.test.ts.)
import { describe, expect, it } from "vitest";
import { OPERATIONS, type Operation, toolName } from "#shared/operations.ts";
import { AGENT_TOOLS } from "../mcp/agent-tools.ts";
import { requestJsonSchema } from "../mcp/openapi.ts";
import { MCP_OPERATIONS, operationInput } from "../mcp/operation-tools.ts";

const ops = OPERATIONS as readonly Operation[];

describe("operation schemas", () => {
	it("only give JSON bodies to methods that send one", () => {
		for (const op of ops) {
			if (op.method === "GET" || op.method === "DELETE") expect(op.body, op.id).toBeUndefined();
		}
	});

	it("describe every request field and convert to JSON Schema", () => {
		for (const op of ops) {
			for (const part of [op.params, op.query]) {
				if (!part) continue;
				const json = requestJsonSchema(part) as { properties: Record<string, { description?: string }> };
				for (const [field, property] of Object.entries(json.properties)) {
					expect(property.description, `${op.id}.${field}`).toBeTruthy();
				}
			}
			if (op.body) expect(() => requestJsonSchema(op.body as never), op.id).not.toThrow();
		}
	});
});

describe("MCP tool inputs", () => {
	it("build for every MCP operation without name collisions", () => {
		for (const op of MCP_OPERATIONS) expect(() => operationInput(op), op.id).not.toThrow();
	});

	it("skip operations marked mcp: false", () => {
		const names = MCP_OPERATIONS.map((op) => toolName(op.id));
		expect(names).not.toContain("rooms_video");
		expect(names).not.toContain("events_stream");
		expect(names).not.toContain("files_put");
		expect(names).toContain("videos_get");
	});

	it("accept JSON booleans and numbers for query fields, an idempotency key on writes and ifMatch on PATCH", () => {
		const list = MCP_OPERATIONS.find((op) => op.id === "videos.list");
		if (!list) throw new Error("videos.list missing");
		expect(operationInput(list).schema.safeParse({ limit: 5, latestOnly: false }).success).toBe(true);

		const create = MCP_OPERATIONS.find((op) => op.id === "folders.create");
		if (!create) throw new Error("folders.create missing");
		const input = operationInput(create);
		expect(input.schema.safeParse({ name: "Launch", idempotencyKey: "abc" }).success).toBe(true);

		const update = MCP_OPERATIONS.find((op) => op.id === "folders.update");
		if (!update) throw new Error("folders.update missing");
		expect(operationInput(update).acceptsIfMatch).toBe(true);
	});

	it("never reuse a name between composite and generated tools", () => {
		const generated = new Set(MCP_OPERATIONS.map((op) => toolName(op.id)));
		for (const tool of AGENT_TOOLS) expect(generated.has(tool.name), tool.name).toBe(false);
	});
});
