// POST /batch: sub-requests run in order through the whole app, as the caller,
// with the same auth, scopes, constraints, audit, idempotency and rate limit
// as if each were sent alone.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiKeySecretResponse, AuditEntry, BatchResponse, WhoAmIResponse } from "#shared/api.ts";
import type { Folder, ListResponse } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { auditLog, projects } from "../db/schema.ts";
import { ADMIN, call, createFolder, json, MEMBER, resetTables, setup } from "./api-helpers.ts";

const API_HOST = "kinema-api.test";

beforeEach(resetTables);

type Item = {
	method: string;
	path: string;
	body?: unknown;
	ifMatch?: string;
	idempotencyKey?: string;
};

function batch(
	requests: Item[],
	extra: Record<string, unknown> = {},
	options: Parameters<typeof call>[1] = {},
) {
	return call("/api/batch", { ...options, method: "POST", body: { requests, ...extra } });
}

async function runBatch(
	requests: Item[],
	extra: Record<string, unknown> = {},
	options: Parameters<typeof call>[1] = {},
): Promise<BatchResponse["results"]> {
	return (
		await json<BatchResponse>("/api/batch", { ...options, method: "POST", body: { requests, ...extra } })
	).results;
}

async function createKey(body: Record<string, unknown> = {}, as = ADMIN): Promise<ApiKeySecretResponse> {
	return json<ApiKeySecretResponse>(
		"/api/keys",
		{ method: "POST", as, body: { name: "test", preset: "full", ...body } },
		201,
	);
}

function withKey(secret: string, headers: Record<string, string> = {}) {
	return { host: API_HOST, headers: { authorization: `Bearer ${secret}`, ...headers } };
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("POST /batch", () => {
	it("runs requests in order and returns status, etag and body for each", async () => {
		await setup();
		const created = await createFolder("Original");
		const results = await runBatch([
			{ method: "GET", path: `/folders/${created.id}` },
			{ method: "PATCH", path: `/folders/${created.id}`, ifMatch: created.etag, body: { name: "Renamed" } },
			{ method: "PATCH", path: `/folders/${created.id}`, ifMatch: created.etag, body: { name: "Stale" } },
			{ method: "POST", path: "/folders", body: { name: "Child", parentId: created.id } },
			{ method: "GET", path: `/folders?parent=${created.id}` },
			{ method: "GET", path: "/no-such-endpoint" },
		]);
		expect(results.map((r) => [r.status, r.skipped])).toEqual([
			[200, false],
			[200, false],
			[412, false],
			[201, false],
			[200, false],
			[404, false],
		]);
		const [get, patch, stale, post, list, missing] = results;
		expect(get?.etag).toBe(created.etag);
		expect((patch?.body as { folder: Folder }).folder.name).toBe("Renamed");
		expect(patch?.etag).toBe((patch?.body as { folder: Folder }).folder.etag);
		expect(stale?.body).toMatchObject({ error: { code: "precondition_failed" } });
		const child = (post?.body as { folder: Folder }).folder;
		expect((list?.body as ListResponse<Folder>).data.map((f) => f.id)).toEqual([child.id]);
		expect(missing?.body).toMatchObject({ error: { code: "not_found" } });
	});

	it("stops at the first error with stopOnError, skipping the rest", async () => {
		await setup();
		const results = await runBatch(
			[
				{ method: "POST", path: "/folders", body: { name: "One" } },
				{ method: "POST", path: "/folders", body: { name: "" } },
				{ method: "POST", path: "/folders", body: { name: "Never" } },
			],
			{ stopOnError: true },
		);
		expect(results.map((r) => [r.status, r.skipped])).toEqual([
			[201, false],
			[400, false],
			[0, true],
		]);
		expect(results[2]).toEqual({ status: 0, skipped: true, etag: null, body: null });
		const names = (await getDb(env).select().from(projects)).map((p) => p.name);
		expect(names).toEqual(["One"]);
	});

	it("runs each request as the caller: Access identity and API keys alike", async () => {
		await setup();
		const asMember = await runBatch([{ method: "GET", path: "/whoami" }], {}, { as: MEMBER });
		expect((asMember[0]?.body as WhoAmIResponse).user.email).toBe(MEMBER);

		const { key, secret } = await createKey({ preset: "read-only" });
		const res = await json<BatchResponse>("/api/batch", {
			...withKey(secret),
			method: "POST",
			body: {
				requests: [
					{ method: "GET", path: "/whoami" },
					{ method: "POST", path: "/folders", body: { name: "Nope" } },
				],
			},
		});
		const [who, write] = res.results;
		expect((who?.body as WhoAmIResponse).key?.id).toBe(key.id);
		expect(write?.status).toBe(403);
		expect(write?.body).toMatchObject({ error: { code: "insufficient_scope" } });
	});

	it("audits every sub-request with <batch request id>.<index>", async () => {
		await setup();
		await runBatch(
			[
				{ method: "POST", path: "/folders", body: { name: "A" } },
				{ method: "GET", path: "/folders" },
				{ method: "POST", path: "/folders", body: { name: "B" } },
			],
			{},
			{ headers: { "kinema-request-id": "req_parent" } },
		);
		const page = await json<ListResponse<AuditEntry>>("/api/audit");
		expect(page.data.map((e) => [e.operation, e.requestId])).toEqual([
			["batch.run", "req_parent"],
			["folders.create", "req_parent.2"],
			["folders.create", "req_parent.0"],
		]);
	});

	it("honours each request's Idempotency-Key", async () => {
		await setup();
		const item = { method: "POST", path: "/folders", body: { name: "Once" }, idempotencyKey: "fold-1" };
		const first = await runBatch([item, item]);
		expect(first.map((r) => r.status)).toEqual([201, 201]);
		const id = (first[0]?.body as { folder: Folder }).folder.id;
		expect((first[1]?.body as { folder: Folder }).folder.id).toBe(id);
		const again = await runBatch([{ ...item, body: { name: "Different" } }]);
		expect(again[0]?.status).toBe(409);
		expect(await getDb(env).select().from(projects)).toHaveLength(1);
	});

	it("counts every sub-request against the key's rate limit", async () => {
		await setup();
		const { secret } = await createKey({ constraints: { rateLimitPerMinute: 3 } });
		const res = await json<BatchResponse>("/api/batch", {
			...withKey(secret),
			method: "POST",
			body: {
				requests: [
					{ method: "GET", path: "/whoami" },
					{ method: "GET", path: "/whoami" },
					{ method: "GET", path: "/whoami" },
				],
			},
		});
		// The batch itself is the first request of the minute.
		expect(res.results.map((r) => r.status)).toEqual([200, 200, 429]);
		expect(res.results[2]?.body).toMatchObject({ error: { code: "rate_limited" } });
	});

	it.each([
		["a nested batch", { method: "POST", path: "/batch", body: { requests: [] } }],
		["a path that climbs out of /api", { method: "POST", path: "/../webhooks/mux" }],
		["an encoded climb", { method: "GET", path: "/%2e%2e/mcp" }],
		["the event stream", { method: "GET", path: "/events/stream" }],
		["a socket", { method: "GET", path: "/rooms/team" }],
	])("refuses %s before running anything", async (_label, bad) => {
		await setup();
		const res = await batch([{ method: "POST", path: "/folders", body: { name: "First" } }, bad]);
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: { code: string; details?: { index?: number } } };
		expect(body.error.code).toBe("invalid_batch");
		expect(body.error.details?.index).toBe(1);
		expect(await getDb(env).select().from(projects)).toEqual([]);
	});

	it("validates the body: 1 to 50 requests, relative paths", async () => {
		await setup();
		const tooMany = Array.from({ length: 51 }, () => ({ method: "GET", path: "/whoami" }));
		for (const requests of [[], tooMany, [{ method: "GET", path: "https://evil.example/x" }]]) {
			const res = await call("/api/batch", { method: "POST", body: { requests } });
			expect(res.status).toBe(400);
			expect(await errorCode(res)).toBe("invalid_body");
		}
		const fifty = await runBatch(tooMany.slice(0, 50));
		expect(fifty).toHaveLength(50);
	});

	it("records the batch itself in the audit log alongside its writes", async () => {
		await setup();
		await runBatch([{ method: "POST", path: "/folders", body: { name: "X" } }]);
		const ops = (await getDb(env).select().from(auditLog)).map((r) => r.operation).sort();
		expect(ops).toEqual(["batch.run", "folders.create"]);
	});
});
