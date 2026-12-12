// The public agent documents: /openapi.json, /llms.txt and /docs.md, and the
// addresses they print (apps/worker/mcp/site.ts).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ERROR_CODE_LIST } from "#shared/contract.ts";
import { acceptsIdempotencyKey, OPERATIONS, type Operation } from "#shared/operations.ts";
import { rememberSite, siteFor } from "../mcp/site.ts";
import { call } from "./api-helpers.ts";

type OpenApi = {
	openapi: string;
	servers: { url: string }[];
	paths: Record<
		string,
		Record<
			string,
			{
				operationId: string;
				"x-kinema-scope": string | null;
				parameters: unknown[];
				responses: Record<string, { content?: Record<string, { schema?: unknown }> }>;
			}
		>
	>;
	components: { securitySchemes: Record<string, { scheme: string }>; schemas: Record<string, unknown> };
};

describe("GET /openapi.json", () => {
	it("is public OpenAPI 3.1 with every operation, its scope and Idempotency-Key on POSTs", async () => {
		const res = await call("/openapi.json", { host: "kinema-api.example.com", as: "" });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("application/json");
		const text = await res.text();
		// No real-format secret (knm_ and 64 letters; the example has digits), new or legacy.
		expect(text).not.toMatch(/knm_[A-Za-z]{64}|knm_[0-9A-Za-z]{16}_/);
		const doc = JSON.parse(text) as OpenApi;
		expect(doc.openapi).toBe("3.1.0");
		expect(doc.servers[0]?.url).toBe("https://kinema-api.example.com/api");
		expect(doc.components.securitySchemes.apiKey?.scheme).toBe("bearer");

		for (const op of OPERATIONS as readonly Operation[]) {
			const path = op.path.replace(/:([A-Za-z]+)/g, "{$1}");
			const entry = doc.paths[path]?.[op.method.toLowerCase()];
			expect(entry?.operationId, op.id).toBe(op.id);
			expect(entry?.["x-kinema-scope"], op.id).toBe(op.scope);
			const hasIdempotency = JSON.stringify(entry?.parameters).includes("IdempotencyKey");
			expect(hasIdempotency, op.id).toBe(acceptsIdempotencyKey(op));
			expect(JSON.stringify(entry?.parameters).includes("IfMatch"), op.id).toBe(op.ifMatch === true);
			const success = entry?.responses[String(op.status)]?.content?.["application/json"]?.schema;
			expect(success, `${op.id} typed response`).toBeTruthy();
			expect(JSON.stringify(success), op.id).not.toBe(JSON.stringify({ type: "object" }));
		}
		// Every $ref points at a component that exists.
		const refs = [...text.matchAll(/"\$ref": "#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1] ?? "");
		for (const ref of new Set(refs)) expect(doc.components.schemas[ref], ref).toBeDefined();
		expect(text).not.toContain('"#/$defs/');
	});
});

describe("agent docs", () => {
	it("serves /llms.txt listing every operation by the id the api tool takes", async () => {
		const res = await call("/llms.txt", { host: "kinema-api.example.com", as: "" });
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).toContain("claude mcp add --transport http kinema https://kinema-api.example.com/mcp");
		expect(text).toContain("`api` tool");
		for (const op of OPERATIONS as readonly Operation[]) {
			expect(text, op.id).toContain(`\`${op.id}\` \`${op.method} /api${op.path}\``);
			if (op.mcp === false)
				expect(text, op.id).toContain(
					`${op.path}\` (${op.scope ?? "no scope"}): ${op.summary}. Not over MCP.`,
				);
		}
	});

	it("serves /docs.md with the guide and a reference entry per operation", async () => {
		const res = await call("/docs.md", { host: "kinema-api.example.com", as: "" });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/markdown");
		const text = await res.text();
		for (const heading of [
			"## Concepts",
			"## Conventions",
			"## Recipes",
			"## Errors and how to recover",
			"# Operation reference",
		]) {
			expect(text).toContain(heading);
		}
		expect(text).toContain("A **variant** is an alternative");
		expect((text.match(/^### \d+\. /gm) ?? []).length).toBeGreaterThanOrEqual(8);
		// Every error code has the anchor that error bodies link to.
		for (const code of ERROR_CODE_LIST)
			expect(text, code).toContain(`id="error-${code.replaceAll("_", "-")}"`);
		for (const op of OPERATIONS) expect(text, op.id).toContain(`\`${op.method} /api${op.path}\``);
	});
});

describe("siteFor", () => {
	const vars = (apiOrigin: string, appOrigin: string) => ({
		...env,
		API_ORIGIN: apiOrigin,
		APP_ORIGIN: appOrigin,
	});

	it("prints the configured origins, without trailing slashes", () => {
		const site = siteFor(
			vars("https://api.example.org/", " https://app.example.org "),
			new Request("https://x.workers.dev/docs.md"),
		);
		expect(site).toEqual({ apiOrigin: "https://api.example.org", appOrigin: "https://app.example.org" });
	});

	it("falls back to the request's own origin when they are unset", () => {
		const site = siteFor(vars("", ""), new Request("https://kinema.example.net/llms.txt"));
		expect(site).toEqual({
			apiOrigin: "https://kinema.example.net",
			appOrigin: "https://kinema.example.net",
		});
	});

	it("gives an in-process /mcp request the outer request's site", () => {
		const inner = new Request("https://internal/api/whoami");
		const outer = { apiOrigin: "https://kinema.example.net", appOrigin: "https://kinema.example.net" };
		rememberSite(inner, outer);
		expect(siteFor(vars("", ""), inner)).toBe(outer);
		expect(siteFor(vars("", ""), new Request("https://internal/api/whoami")).apiOrigin).toBe(
			"https://internal",
		);
	});
});
