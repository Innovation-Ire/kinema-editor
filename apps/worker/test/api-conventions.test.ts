// The API's cross-cutting conventions, checked once against real routes:
// the error envelope and request ids, If-Match preconditions, Idempotency-Key
// replays on POST and PATCH, and the rate-limit response.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiKeySecretResponse } from "#shared/api.ts";
import { type ApiError, apiErrorSchema, ERROR_CODES, type Folder } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { projects } from "../db/schema.ts";
import { call, createFolder, json, resetTables, setup } from "./api-helpers.ts";

const API_HOST = "kinema-api.test";

beforeEach(resetTables);

async function errorOf(res: Response): Promise<ApiError["error"]> {
	const body: unknown = await res.json();
	const parsed = apiErrorSchema.safeParse(body);
	if (!parsed.success) throw new Error(`not the error envelope: ${JSON.stringify(body)}`);
	return parsed.data.error;
}

async function createKey(body: Record<string, unknown> = {}): Promise<ApiKeySecretResponse> {
	return json<ApiKeySecretResponse>(
		"/api/keys",
		{ method: "POST", body: { name: "test", preset: "full", ...body } },
		201,
	);
}

describe("error envelope and request ids", () => {
	it("gives every error code, message, hint, docs and requestId, matching the header", async () => {
		await setup();
		const res = await call("/api/folders", { method: "POST", body: { name: "" } });
		expect(res.status).toBe(400);
		const header = res.headers.get("kinema-request-id");
		expect(header).toBeTruthy();
		const error = await errorOf(res);
		expect(error.code).toBe("invalid_body");
		expect(error.message).toMatch(/name/);
		expect(error.hint).toBeTruthy();
		expect(error.docs).toBe("https://kinema-api.example.com/docs.md#error-invalid-body");
		expect(error.requestId).toBe(header);
	});

	it("answers an unknown route with the same 404 envelope", async () => {
		await setup();
		for (const path of ["/api/no-such-thing", "/api/folders/x/nothing-here", "/nowhere"]) {
			const res = await call(path);
			expect(res.status, path).toBe(404);
			const error = await errorOf(res);
			expect(error.code).toBe("not_found");
			expect(error.requestId).toBe(res.headers.get("kinema-request-id"));
		}
	});

	it("sets Kinema-Request-Id on successes too, honouring a valid incoming id", async () => {
		await setup();
		const res = await call("/api/whoami", { headers: { "kinema-request-id": "req_mine.3" } });
		expect(res.status).toBe(200);
		expect(res.headers.get("kinema-request-id")).toBe("req_mine.3");
		const fresh = await call("/api/whoami", { headers: { "kinema-request-id": "bad id with spaces" } });
		expect(fresh.headers.get("kinema-request-id")).toMatch(/^req_/);
		expect(fresh.headers.get("kinema-request-id")).not.toContain(" ");
	});

	it("uses the code's default status and hint", async () => {
		await setup();
		const res = await call("/api/whoami", { host: API_HOST, headers: { authorization: "Bearer nope" } });
		expect(res.status).toBe(ERROR_CODES.invalid_api_key.status);
		const error = await errorOf(res);
		expect(error).toMatchObject({ code: "invalid_api_key", hint: ERROR_CODES.invalid_api_key.hint });
	});
});

describe("If-Match", () => {
	it("refuses a stale etag with 412 precondition_failed, and accepts the current one or *", async () => {
		await setup();
		const folder = await createFolder("Original");
		expect(folder.etag).toBeTruthy();
		const first = await json<{ folder: Folder }>(`/api/folders/${folder.id}`, {
			method: "PATCH",
			headers: { "if-match": `"${folder.etag}"` },
			body: { name: "First" },
		});
		// Etags are updatedAt: make sure the clock moved so the old one is stale.
		if (first.folder.etag === folder.etag) {
			await getDb(env)
				.update(projects)
				.set({ updatedAt: Date.now() + 1000 });
		}
		const stale = await call(`/api/folders/${folder.id}`, {
			method: "PATCH",
			headers: { "if-match": folder.etag },
			body: { name: "Lost update" },
		});
		expect(stale.status).toBe(412);
		const error = await errorOf(stale);
		expect(error.code).toBe("precondition_failed");
		const current = await json<{ folder: Folder }>(`/api/folders/${folder.id}`);
		expect(current.folder.name).toBe("First");
		expect(error.details).toMatchObject({ etag: current.folder.etag });

		const ok = await call(`/api/folders/${folder.id}`, {
			method: "PATCH",
			headers: { "if-match": `W/"${current.folder.etag}"` },
			body: { name: "Second" },
		});
		expect(ok.status).toBe(200);
		const star = await call(`/api/folders/${folder.id}`, {
			method: "PATCH",
			headers: { "if-match": "*" },
			body: { name: "Third" },
		});
		expect(star.status).toBe(200);
	});
});

describe("Idempotency-Key", () => {
	it("replays a POST", async () => {
		await setup();
		const send = () =>
			call("/api/folders", {
				method: "POST",
				headers: { "idempotency-key": "k-post" },
				body: { name: "Once" },
			});
		const first = await send();
		expect(first.status).toBe(201);
		const replay = await send();
		expect(replay.status).toBe(201);
		expect(replay.headers.get("idempotent-replayed")).toBe("true");
		expect(await replay.json()).toEqual(await first.json());
		expect(await getDb(env).select().from(projects)).toHaveLength(1);
	});

	it("replays a PATCH, and refuses the key for a different body", async () => {
		await setup();
		const folder = await createFolder("Before");
		const patch = (name: string) =>
			call(`/api/folders/${folder.id}`, {
				method: "PATCH",
				headers: { "idempotency-key": "k-patch" },
				body: { name },
			});
		const first = await patch("After");
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as { folder: Folder };
		// Someone else renames it in between; the replay still answers with the first response.
		await json(`/api/folders/${folder.id}`, { method: "PATCH", body: { name: "Meanwhile" } });
		const replay = await patch("After");
		expect(replay.headers.get("idempotent-replayed")).toBe("true");
		expect(((await replay.json()) as { folder: Folder }).folder).toEqual(firstBody.folder);
		const current = await json<{ folder: Folder }>(`/api/folders/${folder.id}`);
		expect(current.folder.name).toBe("Meanwhile");

		const conflict = await patch("Other");
		expect(conflict.status).toBe(409);
		expect((await errorOf(conflict)).code).toBe("idempotency_conflict");
	});

	it("refuses an over-long key", async () => {
		await setup();
		const res = await call("/api/folders", {
			method: "POST",
			headers: { "idempotency-key": "x".repeat(256) },
			body: { name: "Long" },
		});
		expect(res.status).toBe(400);
		expect((await errorOf(res)).code).toBe("invalid_idempotency_key");
	});
});

describe("rate limit", () => {
	it("answers 429 rate_limited in the envelope with Retry-After and a request id", async () => {
		await setup();
		const { secret } = await createKey({ constraints: { rateLimitPerMinute: 1 } });
		const send = () =>
			call("/api/whoami", { host: API_HOST, headers: { authorization: `Bearer ${secret}` } });
		expect((await send()).status).toBe(200);
		const limited = await send();
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("60");
		const error = await errorOf(limited);
		expect(error).toMatchObject({ code: "rate_limited", hint: ERROR_CODES.rate_limited.hint });
		expect(error.requestId).toBe(limited.headers.get("kinema-request-id"));
	});
});
