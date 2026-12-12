// The registry (shared/operations.ts) is the single source for routes,
// scopes, MCP tools, OpenAPI and docs. These checks keep it complete: every
// Hono route has an entry and every entry has a route, a scope decision, a
// description, schemas, events and at least one example that validates.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EVENT_TYPES, SYSTEM_EVENT_TYPES } from "#shared/api.ts";
import { apiErrorSchema } from "#shared/contract.ts";
import { OPERATIONS, type Operation, toolName } from "#shared/operations.ts";
import { PATH_RESOLVERS } from "../api/enforce.ts";
import { app } from "../app.ts";

const ops = OPERATIONS as readonly Operation[];

/** Routes outside the registry on purpose: health and the signature-authenticated Mux webhook. */
const UNREGISTERED = new Set(["GET /api/health"]);

const pathParams = (path: string) => [...path.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1] ?? "");
const shapeOf = (path: string) => path.replace(/:[A-Za-z]+/g, ":");

describe("operation registry", () => {
	it("has unique ids, unique method+path pairs and snake_case tool names", () => {
		expect(new Set(ops.map((op) => op.id)).size).toBe(ops.length);
		expect(new Set(ops.map((op) => `${op.method} ${shapeOf(op.path)}`)).size).toBe(ops.length);
		for (const op of ops) {
			expect(op.id, op.id).toMatch(/^[a-z]+\.[a-z]+(_[a-z]+)*$/);
			expect(toolName(op.id), op.id).toMatch(/^[a-z][a-z_]*$/);
		}
	});

	it("documents every operation: summary, description, scope decision, events", () => {
		for (const op of ops) {
			expect(op.summary.length, `${op.id} summary`).toBeGreaterThan(5);
			expect(op.summary, `${op.id} summary is one line`).not.toMatch(/\n/);
			expect(op.description.length, `${op.id} description`).toBeGreaterThan(40);
			expect(Array.isArray(op.events), `${op.id} events`).toBe(true);
			if (op.scope === null) expect(["whoami.get", "batch.run"], op.id).toContain(op.id);
			if (op.method === "GET") expect(op.events, `${op.id}: reads emit nothing`).toEqual([]);
			if (op.ifMatch) expect(op.method, op.id).toBe("PATCH");
			if (op.dryRun) expect(Object.keys(op.query?.shape ?? {}), op.id).toContain("dryRun");
			if (op.expand) expect(Object.keys(op.query?.shape ?? {}), op.id).toContain("expand");
		}
	});

	it("declares path params that match the path, and the right access mode", () => {
		for (const op of ops) {
			const names = pathParams(op.path);
			expect(Object.keys(op.params?.shape ?? {}).sort(), `${op.id} params`).toEqual([...names].sort());
			const resolved = names.some((n) => n in PATH_RESOLVERS);
			if (resolved) expect(op.access, `${op.id} access`).toBe("path");
			else expect(op.access, `${op.id} access`).not.toBe("path");
		}
	});

	it("has examples that validate against the operation's schemas", () => {
		for (const op of ops) {
			expect(op.examples.length, `${op.id} examples`).toBeGreaterThan(0);
			expect(
				op.examples.some((e) => e.response.status === op.status),
				`${op.id}: an example of the success status ${op.status}`,
			).toBe(true);
			for (const [i, example] of op.examples.entries()) {
				const where = `${op.id} example ${i + 1}`;
				if (op.params) {
					expect(Object.keys(example.params ?? {}).sort(), `${where} params`).toEqual(
						pathParams(op.path).sort(),
					);
				}
				if (example.query) {
					const text = Object.fromEntries(Object.entries(example.query).map(([k, v]) => [k, String(v)]));
					const parsed = (op.query ?? z.object({}).strict()).safeParse(text);
					expect(parsed.success, `${where} query: ${parsed.error?.message}`).toBe(true);
				}
				if (example.body !== undefined) {
					expect(op.body, `${where}: body given but the operation has none`).toBeDefined();
					const parsed = op.body?.safeParse(example.body);
					expect(parsed?.success, `${where} body: ${parsed?.error?.message}`).toBe(true);
				}
				const { status, body } = example.response;
				const schema = status >= 200 && status < 300 ? op.response : apiErrorSchema;
				const parsed = schema.safeParse(body);
				expect(parsed.success, `${where} response: ${parsed.error?.message}`).toBe(true);
			}
		}
	});

	it("derives the event types from the operations plus system events", () => {
		const fromOps = new Set([...ops.flatMap((op) => op.events), ...SYSTEM_EVENT_TYPES]);
		expect([...fromOps].sort()).toEqual([...EVENT_TYPES].sort());
	});

	it("has a route for every operation and an operation for every route", () => {
		const routes = new Set(
			app.routes
				.filter((r) => r.path.startsWith("/api/") && r.method !== "ALL" && !r.path.endsWith("*"))
				.map((r) => `${r.method} ${shapeOf(r.path)}`),
		);
		const registered = new Set(ops.map((op) => `${op.method} ${shapeOf(`/api${op.path}`)}`));
		const unregistered = [...routes].filter((r) => !registered.has(r) && !UNREGISTERED.has(r));
		const missing = [...registered].filter((r) => !routes.has(r));
		expect(unregistered, "routes without a registry entry").toEqual([]);
		expect(missing, "registry entries without a route").toEqual([]);
	});
});
