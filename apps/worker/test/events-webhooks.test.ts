import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KinemaEvent, Scope, Webhook, WebhookDelivery, WebhookSecretResponse } from "#shared/api.ts";
import type { ListResponse } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { apiKeys } from "../db/schema/auth.ts";
import { events, webhookDeliveries, webhooks } from "../db/schema.ts";
import { type EmitEventFromEnvInput, emitEventFromEnv, type WebhookQueueMessage } from "../events/emit.ts";
import {
	backoffSeconds,
	DISABLE_AFTER_MS,
	DISABLED_REASON,
	handleWebhookQueue,
	RETRY_WINDOW_MS,
	USER_AGENT,
} from "../events/queue.ts";
import { checkWebhookUrl } from "../events/url-safety.ts";
import {
	ADMIN,
	call,
	json,
	MEMBER,
	resetTables,
	seedApiKey,
	seedFolder,
	setup,
	VIEWER,
} from "./api-helpers.ts";

type WebhookList = ListResponse<Webhook>;
type DeliveryList = ListResponse<WebhookDelivery>;

const db = getDb(env);
const HOOK_URL = "https://hooks.example.com/kinema";

async function createKey(email: string, scopes: Scope[], folderIds: string[] | null = null) {
	return seedApiKey(email, { scopes, folderIds, name: "test key" });
}

/** Captures what emit sends to WEBHOOK_QUEUE instead of running the real consumer. */
function fakeQueueEnv() {
	const sent: WebhookQueueMessage[] = [];
	const metadata = { metrics: { backlogCount: 0, backlogBytes: 0 } };
	const queue = {
		async send(body: WebhookQueueMessage) {
			sent.push(body);
			return { metadata };
		},
		async sendBatch(messages: Iterable<{ body: WebhookQueueMessage }>) {
			for (const m of messages) sent.push(m.body);
			return { metadata };
		},
		async metrics() {
			return metadata.metrics;
		},
	} as unknown as Queue;
	return { sent, env: { ...env, WEBHOOK_QUEUE: queue } as Env };
}

async function emitTo(
	target: Env,
	input: Omit<EmitEventFromEnvInput, "data"> & { data?: KinemaEvent["data"] },
): Promise<number> {
	const id = await emitEventFromEnv(target, db, { data: {}, ...input });
	if (id === null) throw new Error("emit failed");
	return id;
}

async function createWebhook(body: Record<string, unknown> = {}, options: Parameters<typeof call>[1] = {}) {
	return json<WebhookSecretResponse>(
		"/api/webhooks",
		{ ...options, method: "POST", body: { url: HOOK_URL, ...body } },
		201,
	);
}

type Captured = { url: string; headers: Headers; body: string };

function fakeFetch(respond: () => Response | Promise<Response>) {
	const calls: Captured[] = [];
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body) });
		return respond();
	}) as typeof fetch;
	return { calls, fetchImpl };
}

async function deliver(
	message: WebhookQueueMessage,
	deps: Parameters<typeof handleWebhookQueue>[2],
	attempts = 1,
) {
	const batch = createMessageBatch<WebhookQueueMessage>("kinema-webhooks", [
		{ id: `msg-${message.eventId}-${attempts}`, timestamp: Date.now(), attempts, body: message },
	]);
	// getQueueResult() doesn't report delaySeconds (the test harness drops retry options), so spy on retry.
	const [queued] = batch.messages;
	if (!queued) throw new Error("empty batch");
	const retry = vi.spyOn(queued, "retry");
	const ctx = createExecutionContext();
	await handleWebhookQueue(batch as MessageBatch<unknown>, env, deps);
	const result = await getQueueResult(batch, ctx);
	return { ...result, retryDelays: retry.mock.calls.map(([options]) => options?.delaySeconds) };
}

/** Independent check of `Kinema-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "t.body")>`. */
async function expectValidSignature(header: string | null, secret: string, body: string) {
	const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? "");
	expect(match).not.toBeNull();
	const [, t, v1] = match as RegExpExecArray;
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	const signature = Uint8Array.from((v1 ?? "").match(/../g) ?? [], (h) => Number.parseInt(h, 16));
	const ok = await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(`${t}.${body}`));
	expect(ok).toBe(true);
	expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(60);
}

describe("webhook URL safety", () => {
	it.each([
		"http://hooks.example.com/x",
		"https://localhost/x",
		"https://api.localhost/x",
		"https://127.0.0.1/x",
		"https://0x7f000001/x",
		"https://2130706433/x",
		"https://10.1.2.3/x",
		"https://172.20.0.1/x",
		"https://192.168.1.1/x",
		"https://169.254.169.254/latest/meta-data",
		"https://100.64.0.1/x",
		"https://0.0.0.0/x",
		"https://[::1]/x",
		"https://[::]/x",
		"https://[fe80::1]/x",
		"https://[fd00::1]/x",
		"https://[::ffff:127.0.0.1]/x",
		"https://[::ffff:a9fe:a9fe]/x",
		"https://[64:ff9b::a00:1]/x",
		"https://metadata.internal/x",
		"https://printer.local/x",
		"https://intranet/x",
		"https://127.0.0.1.nip.io/x",
		"https://user:pass@hooks.example.com/x",
		"https://kinema.test/x",
		"not a url",
	])("refuses %s", (url) => {
		expect(checkWebhookUrl(url).ok).toBe(false);
	});

	it.each([
		"https://hooks.example.com/x",
		"https://8.8.8.8/x",
		"https://[2606:4700::1111]/x",
		"https://hooks.example.com:8443/x",
	])("accepts %s", (url) => {
		expect(checkWebhookUrl(url).ok).toBe(true);
	});

	it("refuses the Worker's own host", () => {
		expect(checkWebhookUrl("https://kinema.example.com/api", "kinema.example.com").ok).toBe(false);
	});
});

describe("webhooks", () => {
	let teamId: string;
	let folderA: string;
	let folderB: string;

	beforeEach(async () => {
		await resetTables();
		const { team } = await setup();
		teamId = team.id;
		folderA = await seedFolder(teamId, "A");
		folderB = await seedFolder(teamId, "B");
		await db.delete(events);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("create, list, update, rotate and delete", async () => {
		const created = await createWebhook({ description: "CI", eventTypes: ["comment.created"] });
		expect(created.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
		expect(created.webhook).toMatchObject({
			url: HOOK_URL,
			description: "CI",
			eventTypes: ["comment.created"],
			folderIds: null,
			enabled: true,
			owner: { email: ADMIN },
			createdByKeyId: null,
		});
		const id = created.webhook.id;

		const list = await json<WebhookList>("/api/webhooks");
		expect(list.data.map((w) => w.id)).toEqual([id]);
		expect(list.nextCursor).toBeNull();
		expect(JSON.stringify(list)).not.toContain(created.secret);

		const paused = await json<{ webhook: Webhook }>(`/api/webhooks/${id}`, {
			method: "PATCH",
			body: { enabled: false },
		});
		expect(paused.webhook.enabled).toBe(false);

		const rotated = await json<WebhookSecretResponse>(`/api/webhooks/${id}/rotate-secret`, {
			method: "POST",
		});
		expect(rotated.secret).toMatch(/^whsec_/);
		expect(rotated.secret).not.toBe(created.secret);
		const stored = await db.select().from(webhooks).where(eq(webhooks.id, id)).get();
		expect(stored?.secret).toBe(rotated.secret);

		const deleted = await json<{ webhook: Webhook }>(`/api/webhooks/${id}`, { method: "DELETE" });
		expect(deleted.webhook).toMatchObject({ id, url: HOOK_URL, enabled: false });
		expect((await json<WebhookList>("/api/webhooks")).data).toEqual([]);
		expect((await call(`/api/webhooks/${id}`, { method: "DELETE" })).status).toBe(404);
	});

	it("members see and manage only their own; admins see all; viewers can't manage", async () => {
		const mine = await createWebhook({}, { as: MEMBER });
		const admins = await createWebhook();
		expect((await json<WebhookList>("/api/webhooks", { as: MEMBER })).data.map((w) => w.id)).toEqual([
			mine.webhook.id,
		]);
		expect((await json<WebhookList>("/api/webhooks")).data).toHaveLength(2);
		const res = await call(`/api/webhooks/${admins.webhook.id}`, {
			as: MEMBER,
			method: "PATCH",
			body: { enabled: false },
		});
		expect(res.status).toBe(404);
		expect((await call("/api/webhooks", { as: VIEWER })).status).toBe(403);
	});

	it("refuses unsafe URLs and unknown folders", async () => {
		for (const url of [
			"https://127.0.0.1/x",
			"https://[::1]/x",
			"https://169.254.169.254/x",
			"https://localhost/x",
		]) {
			const res = await call("/api/webhooks", { method: "POST", body: { url } });
			expect(res.status).toBe(400);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_webhook_url");
		}
		expect(
			(await call("/api/webhooks", { method: "POST", body: { url: "http://hooks.example.com" } })).status,
		).toBe(400);
		const res = await call("/api/webhooks", { method: "POST", body: { url: HOOK_URL, folderIds: ["nope"] } });
		expect(res.status).toBe(404);
	});

	it("matches enabled webhooks by event type and folder subtree", async () => {
		const child = await seedFolder(teamId, "A child", folderA);
		const all = (await createWebhook()).webhook.id;
		const comments = (await createWebhook({ eventTypes: ["comment.created"] })).webhook.id;
		const underA = (await createWebhook({ folderIds: [folderA] })).webhook.id;
		const paused = (await createWebhook()).webhook.id;
		await json(`/api/webhooks/${paused}`, { method: "PATCH", body: { enabled: false } });

		const q = fakeQueueEnv();
		const inChild = await emitTo(q.env, { type: "video.created", teamId, folderId: child });
		const inB = await emitTo(q.env, { type: "comment.created", teamId, folderId: folderB });
		const teamLevel = await emitTo(q.env, { type: "member.updated", teamId });
		const sentFor = (eventId: number) =>
			q.sent
				.filter((m) => m.eventId === eventId)
				.map((m) => m.webhookId)
				.sort();
		expect(sentFor(inChild)).toEqual([all, underA].sort());
		expect(sentFor(inB)).toEqual([all, comments].sort());
		expect(sentFor(teamLevel)).toEqual([all]);
	});

	it("a webhook created by a folder-scoped key only gets events inside that key's folders", async () => {
		const key = await createKey(ADMIN, ["webhooks:manage", "events:read", "folders:read"], [folderA]);
		const created = await createWebhook({}, { headers: { authorization: `Bearer ${key.token}` } });
		expect(created.webhook.createdByKeyId).toBe(key.id);

		const q = fakeQueueEnv();
		const inA = await emitTo(q.env, { type: "folder.updated", teamId, folderId: folderA });
		await emitTo(q.env, { type: "folder.updated", teamId, folderId: folderB });
		await emitTo(q.env, { type: "comment.created", teamId, folderId: folderA }); // no comments:read
		expect(q.sent).toEqual([{ webhookId: created.webhook.id, eventId: inA }]);

		// Folders outside the key are refused at creation.
		const res = await call("/api/webhooks", {
			method: "POST",
			headers: { authorization: `Bearer ${key.token}` },
			body: { url: HOOK_URL, folderIds: [folderB] },
		});
		expect(res.status).toBe(403);
	});

	it("delivers a signed POST and records it", async () => {
		const { webhook, secret } = await createWebhook();
		const q = fakeQueueEnv();
		const eventId = await emitTo(q.env, {
			type: "folder.updated",
			teamId,
			folderId: folderA,
			data: { folder: { id: folderA } },
		});
		const http = fakeFetch(() => new Response("ok", { status: 200 }));
		const result = await deliver({ webhookId: webhook.id, eventId }, { fetch: http.fetchImpl });
		expect(result.explicitAcks).toEqual([`msg-${eventId}-1`]);
		expect(result.retryMessages).toEqual([]);

		expect(http.calls).toHaveLength(1);
		const [sent] = http.calls as [Captured];
		expect(sent.url).toBe(HOOK_URL);
		expect(sent.headers.get("kinema-event-id")).toBe(String(eventId));
		expect(sent.headers.get("kinema-event-type")).toBe("folder.updated");
		expect(sent.headers.get("user-agent")).toBe(USER_AGENT);
		expect(sent.headers.get("content-type")).toBe("application/json");
		await expectValidSignature(sent.headers.get("kinema-signature"), secret, sent.body);
		expect(JSON.parse(sent.body)).toMatchObject({
			id: eventId,
			type: "folder.updated",
			teamId,
			folderId: folderA,
			data: { folder: { id: folderA } },
		});

		const { data: deliveries } = await json<DeliveryList>(`/api/webhooks/${webhook.id}/deliveries`);
		expect(deliveries).toMatchObject([
			{
				webhookId: webhook.id,
				eventId,
				eventType: "folder.updated",
				test: false,
				attempt: 1,
				status: 200,
				error: null,
			},
		]);
		const stored = await db.select().from(webhooks).where(eq(webhooks.id, webhook.id)).get();
		expect(stored).toMatchObject({ lastDeliveryStatus: 200, failingSince: null });
	});

	it("retries failures with exponential backoff and records each attempt", async () => {
		const { webhook } = await createWebhook();
		const q = fakeQueueEnv();
		const eventId = await emitTo(q.env, { type: "folder.updated", teamId, folderId: folderA });
		const http = fakeFetch(() => new Response("nope", { status: 500 }));

		const first = await deliver({ webhookId: webhook.id, eventId }, { fetch: http.fetchImpl }, 1);
		expect(first.retryMessages).toEqual([{ msgId: `msg-${eventId}-1` }]);
		expect(first.retryDelays).toEqual([60]);
		const third = await deliver({ webhookId: webhook.id, eventId }, { fetch: http.fetchImpl }, 3);
		expect(third.retryDelays).toEqual([240]);
		expect(backoffSeconds(20)).toBe(3600);

		const rows = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, webhook.id));
		expect(rows.map((r) => [r.attempt, r.status, r.error]).sort()).toEqual([
			[1, 500, "HTTP 500"],
			[3, 500, "HTTP 500"],
		]);
		expect(rows.every((r) => r.nextAttemptAt !== null)).toBe(true);
		const stored = await db.select().from(webhooks).where(eq(webhooks.id, webhook.id)).get();
		expect(stored?.failingSince).not.toBeNull();
		expect(stored?.enabled).toBe(true);

		// A success clears the failure clock.
		const ok = fakeFetch(() => new Response(null, { status: 204 }));
		await deliver({ webhookId: webhook.id, eventId }, { fetch: ok.fetchImpl }, 4);
		const after = await db.select().from(webhooks).where(eq(webhooks.id, webhook.id)).get();
		expect(after).toMatchObject({ failingSince: null, lastDeliveryStatus: 204 });
	});

	it("records network errors and timeouts with no status", async () => {
		const { webhook } = await createWebhook();
		const q = fakeQueueEnv();
		const eventId = await emitTo(q.env, { type: "folder.updated", teamId, folderId: folderA });
		const http = fakeFetch(() => Promise.reject(new TypeError("connection refused")));
		const result = await deliver({ webhookId: webhook.id, eventId }, { fetch: http.fetchImpl });
		expect(result.retryMessages).toHaveLength(1);
		const row = await db
			.select()
			.from(webhookDeliveries)
			.where(eq(webhookDeliveries.webhookId, webhook.id))
			.get();
		expect(row).toMatchObject({ status: null, error: "connection refused" });
	});

	it("stops retrying an event once it is 24 hours old", async () => {
		const { webhook } = await createWebhook();
		const q = fakeQueueEnv();
		const now = Date.now();
		const eventId = await emitTo(q.env, {
			type: "folder.updated",
			teamId,
			folderId: folderA,
			now: now - RETRY_WINDOW_MS + 30_000,
		});
		const http = fakeFetch(() => new Response(null, { status: 503 }));
		const result = await deliver(
			{ webhookId: webhook.id, eventId },
			{ fetch: http.fetchImpl, now: () => now },
			5,
		);
		expect(result.retryMessages).toEqual([]);
		expect(result.explicitAcks).toEqual([`msg-${eventId}-5`]);
		const row = await db
			.select()
			.from(webhookDeliveries)
			.where(eq(webhookDeliveries.webhookId, webhook.id))
			.get();
		expect(row).toMatchObject({ status: 503, nextAttemptAt: null });
	});

	it("disables a webhook that has failed continuously for 3 days", async () => {
		const { webhook } = await createWebhook();
		const q = fakeQueueEnv();
		const http = fakeFetch(() => new Response(null, { status: 500 }));
		const t0 = Date.now();

		const e1 = await emitTo(q.env, { type: "folder.updated", teamId, folderId: folderA, now: t0 });
		await deliver({ webhookId: webhook.id, eventId: e1 }, { fetch: http.fetchImpl, now: () => t0 });
		const failing = await db.select().from(webhooks).where(eq(webhooks.id, webhook.id)).get();
		expect(failing).toMatchObject({ failingSince: t0, enabled: true });

		const t1 = t0 + DISABLE_AFTER_MS;
		const e2 = await emitTo(q.env, { type: "folder.updated", teamId, folderId: folderA, now: t1 });
		const result = await deliver(
			{ webhookId: webhook.id, eventId: e2 },
			{ fetch: http.fetchImpl, now: () => t1 },
		);
		expect(result.retryMessages).toEqual([]);
		const disabled = await db.select().from(webhooks).where(eq(webhooks.id, webhook.id)).get();
		expect(disabled).toMatchObject({ enabled: false, disabledReason: DISABLED_REASON });

		// Queued deliveries for a disabled webhook are dropped without a request.
		const before = http.calls.length;
		const dropped = await deliver({ webhookId: webhook.id, eventId: e1 }, { fetch: http.fetchImpl }, 2);
		expect(dropped.explicitAcks).toHaveLength(1);
		expect(http.calls.length).toBe(before);

		// Re-enabling clears the reason and the failure clock.
		const { webhook: again } = await json<{ webhook: Webhook }>(`/api/webhooks/${webhook.id}`, {
			method: "PATCH",
			body: { enabled: true },
		});
		expect(again).toMatchObject({ enabled: true, disabledReason: null });
	});

	it("re-checks visibility at delivery: a revoked key's webhook is skipped", async () => {
		const key = await createKey(ADMIN, ["webhooks:manage", "folders:read"]);
		const created = await createWebhook({}, { headers: { authorization: `Bearer ${key.token}` } });
		const q = fakeQueueEnv();
		const eventId = await emitTo(q.env, { type: "folder.updated", teamId, folderId: folderA });
		expect(q.sent).toHaveLength(1);

		await db.update(apiKeys).set({ enabled: false }).where(eq(apiKeys.id, key.id));
		const http = fakeFetch(() => new Response(null, { status: 200 }));
		const result = await deliver({ webhookId: created.webhook.id, eventId }, { fetch: http.fetchImpl });
		expect(result.explicitAcks).toHaveLength(1);
		expect(http.calls).toHaveLength(0);
		expect(await db.select().from(webhookDeliveries).all()).toEqual([]);
	});

	it("test sends a signed synthetic event, records it as a test and counts as the last delivery", async () => {
		const { webhook, secret } = await createWebhook({ eventTypes: ["video.ready"] });
		const failingSince = Date.now() - 60_000;
		await db.update(webhooks).set({ failingSince }).where(eq(webhooks.id, webhook.id));
		const calls: Captured[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			calls.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body) });
			return new Response(null, { status: 202 });
		});
		const { delivery } = await json<{ delivery: WebhookDelivery }>(`/api/webhooks/${webhook.id}/test`, {
			method: "POST",
		});
		expect(delivery).toMatchObject({
			webhookId: webhook.id,
			eventId: 0,
			eventType: "video.ready",
			test: true,
			status: 202,
		});
		expect(calls).toHaveLength(1);
		const [sent] = calls as [Captured];
		await expectValidSignature(sent.headers.get("kinema-signature"), secret, sent.body);
		expect(JSON.parse(sent.body)).toMatchObject({
			id: 0,
			type: "video.ready",
			teamId,
			folderId: null,
			data: {},
		});
		const { data: deliveries } = await json<DeliveryList>(`/api/webhooks/${webhook.id}/deliveries`);
		expect(deliveries.map((d) => d.id)).toEqual([delivery.id]);

		// lastDelivery* reflect the test; the failure clock is left alone.
		const stored = await db.select().from(webhooks).where(eq(webhooks.id, webhook.id)).get();
		expect(stored).toMatchObject({ lastDeliveryStatus: 202, failingSince, enabled: true });
		expect(stored?.lastDeliveryAt).toBe(delivery.createdAt);
		const { webhook: shown } = await json<{ webhook: Webhook }>(`/api/webhooks/${webhook.id}`, {
			method: "PATCH",
			body: {},
		});
		expect(shown).toMatchObject({ lastDeliveryStatus: 202, lastDeliveryAt: delivery.createdAt });
	});

	it("a failing test delivery never disables the webhook", async () => {
		const { webhook } = await createWebhook();
		const longAgo = Date.now() - DISABLE_AFTER_MS - 60_000;
		await db.update(webhooks).set({ failingSince: longAgo }).where(eq(webhooks.id, webhook.id));
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 500 }));
		const { delivery } = await json<{ delivery: WebhookDelivery }>(`/api/webhooks/${webhook.id}/test`, {
			method: "POST",
		});
		expect(delivery).toMatchObject({ test: true, status: 500, error: "HTTP 500", nextAttemptAt: null });
		const stored = await db.select().from(webhooks).where(eq(webhooks.id, webhook.id)).get();
		expect(stored).toMatchObject({ enabled: true, failingSince: longAgo, lastDeliveryStatus: 500 });
	});

	it("PATCH changes only the fields it sends (no silent widening)", async () => {
		const { webhook } = await createWebhook({
			description: "Scoped",
			eventTypes: ["comment.created", "video.ready"],
			folderIds: [folderA],
		});
		const paused = await json<{ webhook: Webhook }>(`/api/webhooks/${webhook.id}`, {
			method: "PATCH",
			body: { enabled: false },
		});
		expect(paused.webhook).toMatchObject({
			enabled: false,
			description: "Scoped",
			eventTypes: ["comment.created", "video.ready"],
			folderIds: [folderA],
			url: HOOK_URL,
		});
		const renamed = await json<{ webhook: Webhook }>(`/api/webhooks/${webhook.id}`, {
			method: "PATCH",
			body: { description: "Renamed" },
		});
		expect(renamed.webhook).toMatchObject({
			enabled: false,
			eventTypes: ["comment.created", "video.ready"],
			folderIds: [folderA],
		});
		// null is an explicit "everything".
		const widened = await json<{ webhook: Webhook }>(`/api/webhooks/${webhook.id}`, {
			method: "PATCH",
			body: { eventTypes: null, enabled: true },
		});
		expect(widened.webhook).toMatchObject({ eventTypes: null, folderIds: [folderA], enabled: true });
		const stored = await db.select().from(webhooks).where(eq(webhooks.id, webhook.id)).get();
		expect(stored?.folderIds).toEqual([folderA]);
		const bad = await call(`/api/webhooks/${webhook.id}`, {
			method: "PATCH",
			body: { url: "https://127.0.0.1/x" },
		});
		expect(bad.status).toBe(400);
	});

	it("pages webhooks and deliveries, newest deliveries first, filtered by test", async () => {
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) ids.push((await createWebhook({ description: `hook ${i}` })).webhook.id);
		const first = await json<WebhookList>("/api/webhooks?limit=2");
		expect(first.data.map((w) => w.id)).toEqual(ids.slice(0, 2));
		expect(first.nextCursor).not.toBeNull();
		const second = await json<WebhookList>(`/api/webhooks?limit=2&cursor=${first.nextCursor}`);
		expect(second.data.map((w) => w.id)).toEqual([ids[2]]);
		expect(second.nextCursor).toBeNull();
		expect((await call("/api/webhooks?cursor=garbage")).status).toBe(400);

		const hook = ids[0] as string;
		const now = Date.now();
		const row = { webhookId: hook, eventType: "folder.updated", attempt: 1, status: 200 };
		await db.insert(webhookDeliveries).values([
			{ id: "d1", ...row, eventId: 1, createdAt: now - 3000 },
			{ id: "d2", ...row, eventId: 0, createdAt: now - 2000, test: true },
			{ id: "d3", ...row, eventId: 2, createdAt: now - 1000 },
		]);
		const page1 = await json<DeliveryList>(`/api/webhooks/${hook}/deliveries?limit=2`);
		expect(page1.data.map((d) => d.id)).toEqual(["d3", "d2"]);
		const page2 = await json<DeliveryList>(
			`/api/webhooks/${hook}/deliveries?limit=2&cursor=${page1.nextCursor}`,
		);
		expect(page2).toMatchObject({ data: [{ id: "d1" }], nextCursor: null });
		const tests = await json<DeliveryList>(`/api/webhooks/${hook}/deliveries?test=true`);
		expect(tests.data.map((d) => d.id)).toEqual(["d2"]);
		const real = await json<DeliveryList>(`/api/webhooks/${hook}/deliveries?test=false`);
		expect(real.data.map((d) => d.id)).toEqual(["d3", "d1"]);
		expect((await call(`/api/webhooks/${hook}/deliveries?test=maybe`)).status).toBe(400);
	});
});
