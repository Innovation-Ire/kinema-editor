// WEBHOOK_QUEUE consumer: delivers signed webhook POSTs.
//
// One message = one event to one webhook. Every attempt is recorded in
// webhook_deliveries. Failures retry through the queue with exponential
// backoff (1 min doubling, capped at 1 h) until the event is 24 hours old;
// a webhook that has failed continuously for 3 days is disabled.
// Visibility is checked again at delivery time, so a revoked key or a
// demoted owner stops deliveries already in the queue.
import { eq, sql } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import type { KinemaEvent } from "#shared/api.ts";
import { loadPrincipal } from "../api/key-scope.ts";
import { type Db, getDb } from "../db/client.ts";
import { events, webhookDeliveries, webhooks } from "../db/schema.ts";
import { newId } from "../http.ts";
import type { WebhookQueueMessage } from "./emit.ts";
import { checkWebhookUrl } from "./url-safety.ts";
import { isEventVisible, toKinemaEvents } from "./visibility.ts";

export const DELIVERY_TIMEOUT_MS = 10_000;
export const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DISABLE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
const BACKOFF_BASE_SECONDS = 60;
const BACKOFF_MAX_SECONDS = 60 * 60;
const MAX_ERROR_LENGTH = 300;
export const USER_AGENT = "Kinema-Webhooks/1";
export const DISABLED_REASON = "Deliveries failed continuously for 3 days.";

export type WebhookRow = typeof webhooks.$inferSelect;
export type DeliveryRow = typeof webhookDeliveries.$inferSelect;

/** Injected in tests: a clock and a fetch. */
export type DeliveryDeps = { now?: () => number; fetch?: typeof fetch };

/** Seconds before retry number `attempts` (1-based): 60, 120, 240, ... capped at 3600. */
export function backoffSeconds(attempts: number): number {
	return Math.min(BACKOFF_BASE_SECONDS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_SECONDS);
}

// ---------------------------------------------------------------------------
// Signing: `Kinema-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`.
// The HMAC key is the whole secret string (including `whsec_`), as UTF-8.

function toHex(buffer: ArrayBuffer): string {
	return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signPayload(secret: string, timestamp: number, body: string): Promise<string> {
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`)));
}

export function newWebhookSecret(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const base64 = btoa(String.fromCharCode(...bytes));
	return `whsec_${base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

export type AttemptResult = { ok: boolean; status: number | null; error: string | null; durationMs: number };

/** One signed POST. Never throws; redirects count as failures. */
export async function postEvent(
	hook: Pick<WebhookRow, "url" | "secret">,
	event: KinemaEvent,
	deps: DeliveryDeps = {},
): Promise<AttemptResult> {
	const now = deps.now ?? Date.now;
	const doFetch: typeof fetch = deps.fetch ?? ((input, init) => fetch(input, init));
	const started = now();
	const check = checkWebhookUrl(hook.url);
	if (!check.ok) return { ok: false, status: null, error: check.reason, durationMs: 0 };
	const body = JSON.stringify(event);
	const timestamp = Math.floor(started / 1000);
	try {
		const res = await doFetch(check.url, {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
			headers: {
				"content-type": "application/json",
				"user-agent": USER_AGENT,
				"kinema-signature": `t=${timestamp},v1=${await signPayload(hook.secret, timestamp, body)}`,
				"kinema-event-id": String(event.id),
				"kinema-event-type": event.type,
			},
			body,
		});
		await res.body?.cancel();
		const ok = res.status >= 200 && res.status < 300;
		return { ok, status: res.status, error: ok ? null : `HTTP ${res.status}`, durationMs: now() - started };
	} catch (error) {
		const message =
			error instanceof Error
				? error.name === "TimeoutError"
					? `Timed out after ${DELIVERY_TIMEOUT_MS / 1000} seconds.`
					: error.message
				: String(error);
		return {
			ok: false,
			status: null,
			error: message.slice(0, MAX_ERROR_LENGTH),
			durationMs: now() - started,
		};
	}
}

export async function recordDelivery(
	db: Db,
	values: Omit<DeliveryRow, "id">,
	webhookUpdate: SQLiteUpdateSetSource<typeof webhooks> | null,
): Promise<DeliveryRow> {
	const row: DeliveryRow = { id: newId(), ...values };
	const insert = db.insert(webhookDeliveries).values(row);
	if (webhookUpdate) {
		await db.batch([insert, db.update(webhooks).set(webhookUpdate).where(eq(webhooks.id, values.webhookId))]);
	} else {
		await insert.run();
	}
	return row;
}

// ---------------------------------------------------------------------------

function parseMessage(body: unknown): WebhookQueueMessage | null {
	const m = body as Partial<WebhookQueueMessage> | null;
	return m && typeof m.webhookId === "string" && typeof m.eventId === "number"
		? { webhookId: m.webhookId, eventId: m.eventId }
		: null;
}

type Outcome = { kind: "ack" } | { kind: "retry"; delaySeconds: number };

async function deliverMessage(
	env: Env,
	db: Db,
	message: Message<unknown>,
	deps: DeliveryDeps,
): Promise<Outcome> {
	const now = deps.now ?? Date.now;
	const body = parseMessage(message.body);
	if (!body) {
		console.warn("webhooks: dropping malformed message", message.id);
		return { kind: "ack" };
	}
	const hook = await db.select().from(webhooks).where(eq(webhooks.id, body.webhookId)).get();
	if (!hook?.enabled) return { kind: "ack" }; // deleted or disabled since
	const row = await db.select().from(events).where(eq(events.id, body.eventId)).get();
	if (!row) return { kind: "ack" }; // pruned

	const owner = await loadPrincipal(db, env, hook.ownerUserId, hook.createdByKeyId);
	if (!owner || !(await isEventVisible(db, owner, row))) {
		console.warn("webhooks: owner can no longer see the event; skipping", hook.id, row.id);
		return { kind: "ack" };
	}

	const [event] = await toKinemaEvents(db, [row]);
	if (!event) return { kind: "ack" };
	const attempt = message.attempts;
	const result = await postEvent(hook, event, deps);
	const at = now();
	const base = {
		webhookId: hook.id,
		eventId: row.id,
		eventType: row.type,
		attempt,
		status: result.status,
		error: result.error,
		durationMs: result.durationMs,
		createdAt: at,
		test: false,
	};

	if (result.ok) {
		await recordDelivery(
			db,
			{ ...base, nextAttemptAt: null },
			{ lastDeliveryAt: at, lastDeliveryStatus: result.status, failingSince: null },
		);
		return { kind: "ack" };
	}

	const failingSince = hook.failingSince ?? at;
	if (at - failingSince >= DISABLE_AFTER_MS) {
		await recordDelivery(
			db,
			{ ...base, nextAttemptAt: null },
			{
				lastDeliveryAt: at,
				lastDeliveryStatus: result.status,
				failingSince,
				enabled: false,
				disabledReason: DISABLED_REASON,
			},
		);
		console.warn("webhooks: disabled after 3 days of failures", hook.id);
		return { kind: "ack" };
	}

	const delaySeconds = backoffSeconds(attempt);
	const giveUp = at + delaySeconds * 1000 - row.createdAt > RETRY_WINDOW_MS;
	await recordDelivery(
		db,
		{ ...base, nextAttemptAt: giveUp ? null : at + delaySeconds * 1000 },
		{
			lastDeliveryAt: at,
			lastDeliveryStatus: result.status,
			// Keep the earliest failure if a concurrent delivery already set it.
			failingSince: sql`coalesce(${webhooks.failingSince}, ${failingSince})`,
		},
	);
	return giveUp ? { kind: "ack" } : { kind: "retry", delaySeconds };
}

export async function handleWebhookQueue(
	batch: MessageBatch<unknown>,
	env: Env,
	deps: DeliveryDeps = {},
): Promise<void> {
	const db = getDb(env);
	await Promise.all(
		batch.messages.map(async (message) => {
			try {
				const outcome = await deliverMessage(env, db, message, deps);
				if (outcome.kind === "retry") message.retry({ delaySeconds: outcome.delaySeconds });
				else message.ack();
			} catch (error) {
				// Our own failure (D1, etc.), not the receiver's: retry without recording.
				console.error("webhooks: delivery processing failed", message.id, error);
				message.retry({ delaySeconds: backoffSeconds(message.attempts) });
			}
		}),
	);
}
