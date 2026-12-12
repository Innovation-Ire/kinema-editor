// Event log (poll, long-poll, SSE) and outgoing webhook management. Mounted
// under /api after authentication; scope checks come from shared/operations.ts.
//
// Waiting for new events: readers re-query D1 with backoff (250 ms doubling
// to 2 s for long-polls, 500 ms to 3 s for streams) and are woken at once by
// an event written in the same isolate (emit.ts). A waiting Worker request
// costs no CPU time, and each re-poll is one primary-key range read that
// returns nothing, so this needs no Durable Object, no extra binding, and no
// coupling between a write succeeding and a reader waking up.
import { and, asc, desc, eq, gt, inArray, max, type SQL, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
	createWebhookBody,
	EVENT_TYPES,
	type EventListResponse,
	type EventType,
	type KinemaEvent,
	type Scope,
	updateWebhookBody,
	type Webhook,
	type WebhookDelivery,
	type WebhookSecretResponse,
} from "#shared/api.ts";
import type { ListResponse } from "#shared/contract.ts";
import type { PlatformQuery } from "#shared/operations/platform.ts";
import { splitList } from "#shared/query.ts";
import { isAdmin, parseBody } from "../api/access.ts";
import { cursorOffset, offsetPage, operationQuery, parseQuery } from "../api/conventions.ts";
import { folderIdSubtreeSql } from "../api/folder-scope.ts";
import { loadPrincipal, principalCanSeeResource } from "../api/key-scope.ts";
import { loadUsersById, toUserSummary } from "../api/mappers.ts";
import { currentTeam } from "../bootstrap.ts";
import type { Db } from "../db/client.ts";
import { events, projects, users, webhookDeliveries, webhooks } from "../db/schema.ts";
import { type AppEnv, apiError, newId, type Principal } from "../http.ts";
import { waitForEvent } from "./emit.ts";
import { type DeliveryRow, newWebhookSecret, postEvent, recordDelivery, type WebhookRow } from "./queue.ts";
import { checkWebhookUrl } from "./url-safety.ts";
import { filterVisible, toKinemaEvents } from "./visibility.ts";

export const MAX_PAGE = 200;
/** Pages of filtered-out events scanned per read before returning the advanced cursor. */
const MAX_SCAN_PAGES = 5;
export const STREAM_LIFETIME_MS = 10 * 60 * 1000;
export const HEARTBEAT_MS = 15_000;
/** Streams re-check that the caller's key and role still exist this often. */
const STREAM_REAUTH_MS = 60_000;

export const eventsRoutes = new Hono<AppEnv>();
export const webhooksRoutes = new Hono<AppEnv>();

/**
 * The caller, if it may use `scope`. API keys were already checked against
 * shared/operations.ts (apps/worker/api/enforce.ts); this covers Access users,
 * whose effective scopes are their role's (a viewer can't manage webhooks).
 */
function principalOf(c: Context<AppEnv>, scope: Scope): Principal {
	const principal = c.get("principal") as Principal | undefined;
	if (!principal) apiError(401, "unauthenticated", "Sign in or use an API key.");
	if (!principal.effectiveScopes.has(scope)) {
		apiError(403, "forbidden", `Your role doesn't allow ${scope}.`);
	}
	return principal;
}

// ---------------------------------------------------------------------------
// Events

/** An event id as a cursor: nextCursor, an id, or a Last-Event-ID. */
function parseEventCursor(value: string | undefined, name: string): number | null {
	if (value === undefined || value.trim() === "") return null;
	const text = value.trim();
	const id = /^\d{1,15}$/.test(text) ? Number(text) : Number.NaN;
	if (!Number.isSafeInteger(id)) {
		apiError(400, "invalid_cursor", `${name} must be nextCursor from a previous call or an event id.`);
	}
	return id;
}

function parseTypes(value: string | undefined): EventType[] | null {
	const types = splitList(value);
	if (types.length === 0) return null;
	const known = new Set<string>(EVENT_TYPES);
	const unknown = types.find((t) => !known.has(t));
	if (unknown) apiError(400, "invalid_query", `types: unknown event type "${unknown}".`);
	return types as EventType[];
}

type EventFilter = { types: EventType[] | null; videoId: string | null; folderId: string | null };

function eventFilter(query: { types?: string; video?: string; folder?: string }): EventFilter {
	return { types: parseTypes(query.types), videoId: query.video ?? null, folderId: query.folder ?? null };
}

/** SQL conditions for a filter, after `cursor`. `folder` covers the folder and its whole subtree. */
function eventConditions(cursor: number, filter: EventFilter): SQL | undefined {
	const conditions: SQL[] = [gt(events.id, cursor)];
	if (filter.types) conditions.push(inArray(events.type, filter.types));
	if (filter.videoId) conditions.push(eq(events.videoId, filter.videoId));
	if (filter.folderId) {
		// Seeded with the id itself, so events of a since-deleted folder still match.
		conditions.push(sql`${events.projectId} in (${folderIdSubtreeSql(filter.folderId)})`);
	}
	return and(...conditions);
}

type Page = { events: KinemaEvent[]; cursor: number; caughtUp: boolean };

/**
 * Visible events after `after`, ascending. The cursor moves past events the
 * caller can't see, so a narrowly scoped key never rescans them.
 */
async function readPage(
	db: Db,
	principal: Principal,
	after: number,
	filter: EventFilter,
	limit: number,
): Promise<Page> {
	let cursor = after;
	for (let scan = 0; scan < MAX_SCAN_PAGES; scan++) {
		// The page and its actors (keyed by the page as a subquery) in one batch.
		const where = eventConditions(cursor, filter);
		const [rows, actorRows] = await db.batch([
			db.select().from(events).where(where).orderBy(asc(events.id)).limit(limit),
			db
				.select()
				.from(users)
				.where(
					inArray(
						users.id,
						db
							.select({ id: events.actorUserId })
							.from(events)
							.where(where)
							.orderBy(asc(events.id))
							.limit(limit),
					),
				),
		]);
		const last = rows.at(-1);
		if (!last) return { events: [], cursor, caughtUp: true };
		cursor = last.id;
		const visible = await filterVisible(db, principal, rows);
		if (visible.length > 0) {
			const actors = new Map(actorRows.map((row) => [row.id, row]));
			return { events: await toKinemaEvents(db, visible, actors), cursor, caughtUp: rows.length < limit };
		}
		if (rows.length < limit) return { events: [], cursor, caughtUp: true };
	}
	return { events: [], cursor, caughtUp: false };
}

// GET /api/events?cursor=&types=&video=&folder=&limit=&wait=
eventsRoutes.get("/events", async (c) => {
	const principal = principalOf(c, "events:read");
	const db = c.get("db");
	const query = parseQuery(c, operationQuery("events.list")) as PlatformQuery<"events.list">;
	const filter = eventFilter(query);
	const deadline = Date.now() + query.wait * 1000;
	const signal = c.req.raw.signal;
	let cursor = parseEventCursor(query.cursor ?? query.after, "cursor") ?? 0;
	let backoffMs = 250;
	for (;;) {
		const page = await readPage(db, principal, cursor, filter, query.limit);
		cursor = page.cursor;
		if (page.events.length > 0 || Date.now() >= deadline || signal.aborted) {
			return c.json({ data: page.events, nextCursor: String(cursor) } satisfies EventListResponse);
		}
		// More filtered-out rows to scan: keep going without sleeping.
		if (!page.caughtUp) continue;
		await waitForEvent(Math.min(backoffMs, deadline - Date.now()), signal);
		backoffMs = Math.min(backoffMs * 2, 2000);
	}
});

async function latestEventId(db: Db): Promise<number> {
	const row = await db
		.select({ id: max(events.id) })
		.from(events)
		.get();
	return row?.id ?? 0;
}

// GET /api/events/stream?cursor=&types=&video=&folder=  (Last-Event-ID wins over cursor; neither = live only)
eventsRoutes.get("/events/stream", async (c) => {
	let principal = principalOf(c, "events:read");
	const db = c.get("db");
	const env = c.env;
	const query = parseQuery(c, operationQuery("events.stream")) as PlatformQuery<"events.stream">;
	const filter = eventFilter(query);
	const fromHeader = parseEventCursor(c.req.header("last-event-id"), "Last-Event-ID");
	const fromQuery = parseEventCursor(query.cursor ?? query.after, "cursor");
	let cursor = fromHeader ?? fromQuery ?? (await latestEventId(db));

	return streamSSE(c, async (stream) => {
		const abort = new AbortController();
		stream.onAbort(() => abort.abort());
		c.req.raw.signal.addEventListener("abort", () => abort.abort());

		const started = Date.now();
		const endAt = started + STREAM_LIFETIME_MS;
		let nextHeartbeat = started + HEARTBEAT_MS;
		let nextReauth = started + STREAM_REAUTH_MS;
		let backoffMs = 500;

		// Tell EventSource clients to reconnect quickly when the stream ends.
		await stream.write(`retry: 1000\n: connected, cursor ${cursor}\n\n`);
		while (!abort.signal.aborted && Date.now() < endAt) {
			const page = await readPage(db, principal, cursor, filter, MAX_PAGE);
			cursor = page.cursor;
			for (const event of page.events) {
				await stream.writeSSE({ id: String(event.id), data: JSON.stringify(event) });
			}
			if (page.events.length > 0) backoffMs = 500;
			if (!page.caughtUp) continue; // still replaying

			const now = Date.now();
			if (now >= nextHeartbeat) {
				await stream.write(": heartbeat\n\n");
				nextHeartbeat = now + HEARTBEAT_MS;
			}
			if (now >= nextReauth) {
				const fresh = await loadPrincipal(db, env, principal.user.id, principal.key?.id ?? null);
				// Key revoked or expired, user removed, or demoted below events:read.
				if (!fresh?.effectiveScopes.has("events:read")) break;
				principal = fresh;
				nextReauth = now + STREAM_REAUTH_MS;
			}
			await waitForEvent(Math.min(backoffMs, nextHeartbeat - now, endAt - now), abort.signal);
			backoffMs = Math.min(backoffMs * 2, 3000);
		}
		if (!abort.signal.aborted) await stream.write(": closing, reconnect with Last-Event-ID\n\n");
	});
});

// ---------------------------------------------------------------------------
// Webhooks

function toWebhook(row: WebhookRow, owner: ReturnType<typeof toUserSummary>): Webhook {
	return {
		id: row.id,
		url: row.url,
		description: row.description,
		eventTypes: row.eventTypes as EventType[] | null,
		folderIds: row.folderIds,
		enabled: row.enabled,
		disabledReason: row.disabledReason,
		owner,
		createdByKeyId: row.createdByKeyId,
		createdAt: row.createdAt,
		lastDeliveryAt: row.lastDeliveryAt,
		lastDeliveryStatus: row.lastDeliveryStatus,
	};
}

function toDelivery(row: DeliveryRow): WebhookDelivery {
	return { ...row, eventType: row.eventType as EventType };
}

async function shapeWebhooks(db: Db, rows: readonly WebhookRow[]): Promise<Webhook[]> {
	const owners = await loadUsersById(
		db,
		rows.map((r) => r.ownerUserId),
	);
	return rows.map((row) => toWebhook(row, toUserSummary(owners.get(row.ownerUserId))));
}

async function shapeWebhook(db: Db, row: WebhookRow): Promise<Webhook> {
	const [webhook] = await shapeWebhooks(db, [row]);
	if (!webhook) throw new Error("webhook shaping returned nothing");
	return webhook;
}

/** The webhook, if the caller owns it or is an admin; 404 otherwise (no existence leak). */
async function getManageableWebhook(c: Context<AppEnv>): Promise<WebhookRow> {
	const principal = principalOf(c, "webhooks:manage");
	const row = await c
		.get("db")
		.select()
		.from(webhooks)
		.where(eq(webhooks.id, c.req.param("webhookId") ?? ""))
		.get();
	if (!row || (row.ownerUserId !== principal.user.id && !isAdmin(principal.user))) {
		apiError(404, "not_found", "Webhook not found.");
	}
	return row;
}

function validUrl(c: Context<AppEnv>, raw: string): string {
	const check = checkWebhookUrl(raw, new URL(c.req.url).hostname);
	if (!check.ok) apiError(400, "invalid_webhook_url", check.reason);
	return check.url;
}

/** Every folder must exist and be inside what the caller (and its key) can see. */
async function validFolderIds(c: Context<AppEnv>, folderIds: string[] | null): Promise<string[] | null> {
	if (!folderIds) return null;
	const unique = [...new Set(folderIds)];
	const db = c.get("db");
	const principal = principalOf(c, "webhooks:manage");
	const found = await db.select({ id: projects.id }).from(projects).where(inArray(projects.id, unique)).all();
	const missing = unique.find((id) => !found.some((f) => f.id === id));
	if (missing) apiError(404, "not_found", `Folder ${missing} not found.`);
	for (const projectId of unique) {
		if (!(await principalCanSeeResource(db, principal, { projectId, videoKind: null }))) {
			apiError(403, "outside_key_constraints", `Folder ${projectId} is outside this key's folders.`);
		}
	}
	return unique;
}

webhooksRoutes.get("/webhooks", async (c) => {
	const principal = principalOf(c, "webhooks:manage");
	const db = c.get("db");
	const query = parseQuery(c, operationQuery("webhooks.list")) as PlatformQuery<"webhooks.list">;
	const offset = cursorOffset(query.cursor);
	const select = db.select().from(webhooks);
	const rows = await (isAdmin(principal.user)
		? select
		: select.where(eq(webhooks.ownerUserId, principal.user.id))
	)
		.orderBy(asc(webhooks.createdAt), asc(webhooks.id))
		.limit(query.limit + 1)
		.offset(offset)
		.all();
	const page = offsetPage(rows, query.limit, offset);
	return c.json({
		data: await shapeWebhooks(db, page.data),
		nextCursor: page.nextCursor,
	} satisfies ListResponse<Webhook>);
});

webhooksRoutes.post("/webhooks", async (c) => {
	const principal = principalOf(c, "webhooks:manage");
	const db = c.get("db");
	const body = await parseBody(c, createWebhookBody);
	const secret = newWebhookSecret();
	const row: WebhookRow = {
		id: newId(),
		url: validUrl(c, body.url),
		description: body.description?.trim() || null,
		secret,
		eventTypes: body.eventTypes ? [...new Set(body.eventTypes)] : null,
		folderIds: await validFolderIds(c, body.folderIds),
		ownerUserId: principal.user.id,
		createdByKeyId: principal.key?.id ?? null,
		enabled: true,
		disabledReason: null,
		failingSince: null,
		createdAt: Date.now(),
		lastDeliveryAt: null,
		lastDeliveryStatus: null,
	};
	await db.insert(webhooks).values(row).run();
	const webhook = toWebhook(row, toUserSummary(principal.user));
	return c.json({ webhook, secret } satisfies WebhookSecretResponse, 201);
});

webhooksRoutes.patch("/webhooks/:webhookId", async (c) => {
	const db = c.get("db");
	const existing = await getManageableWebhook(c);
	// updateWebhookBody has no defaults: a field left out is undefined and stays as it is.
	const body = await parseBody(c, updateWebhookBody);
	const patch: Partial<WebhookRow> = {};
	if (body.url !== undefined) patch.url = validUrl(c, body.url);
	if (body.description !== undefined) patch.description = body.description.trim() || null;
	if (body.eventTypes !== undefined) {
		patch.eventTypes = body.eventTypes ? [...new Set(body.eventTypes)] : null;
	}
	if (body.folderIds !== undefined) patch.folderIds = await validFolderIds(c, body.folderIds);
	if (body.enabled !== undefined) {
		patch.enabled = body.enabled;
		// Re-enabling starts the failure clock over.
		if (body.enabled) Object.assign(patch, { disabledReason: null, failingSince: null });
	}
	const row =
		Object.keys(patch).length > 0
			? await db.update(webhooks).set(patch).where(eq(webhooks.id, existing.id)).returning().get()
			: existing;
	return c.json({ webhook: await shapeWebhook(db, row) });
});

webhooksRoutes.delete("/webhooks/:webhookId", async (c) => {
	const db = c.get("db");
	const existing = await getManageableWebhook(c);
	const webhook = await shapeWebhook(db, existing);
	await db.batch([
		db.delete(webhooks).where(eq(webhooks.id, existing.id)),
		db.delete(webhookDeliveries).where(eq(webhookDeliveries.webhookId, existing.id)),
	]);
	return c.json({ webhook });
});

webhooksRoutes.post("/webhooks/:webhookId/rotate-secret", async (c) => {
	const db = c.get("db");
	const existing = await getManageableWebhook(c);
	const secret = newWebhookSecret();
	const row = await db.update(webhooks).set({ secret }).where(eq(webhooks.id, existing.id)).returning().get();
	return c.json({ webhook: await shapeWebhook(db, row), secret } satisfies WebhookSecretResponse);
});

/**
 * Sends a synthetic event now and returns the recorded delivery. Test events
 * have id 0 and empty data. They count as the webhook's last delivery
 * (lastDeliveryAt/Status) but never touch its failure clock or disable it.
 */
webhooksRoutes.post("/webhooks/:webhookId/test", async (c) => {
	const principal = principalOf(c, "webhooks:manage");
	const db = c.get("db");
	const hook = await getManageableWebhook(c);
	const team = await currentTeam(db);
	const now = Date.now();
	const event: KinemaEvent = {
		id: 0,
		type: (hook.eventTypes?.[0] as EventType | undefined) ?? "video.updated",
		createdAt: now,
		teamId: team.id,
		folderId: null,
		videoId: null,
		commentId: null,
		actor: { user: toUserSummary(principal.user), keyId: principal.key?.id ?? null },
		data: {},
	};
	const result = await postEvent(hook, event);
	const delivery = await recordDelivery(
		db,
		{
			webhookId: hook.id,
			eventId: 0,
			eventType: event.type,
			test: true,
			attempt: 1,
			status: result.status,
			error: result.error,
			durationMs: result.durationMs,
			createdAt: now,
			nextAttemptAt: null,
		},
		{ lastDeliveryAt: now, lastDeliveryStatus: result.status },
	);
	return c.json({ delivery: toDelivery(delivery) });
});

webhooksRoutes.get("/webhooks/:webhookId/deliveries", async (c) => {
	const db = c.get("db");
	const hook = await getManageableWebhook(c);
	const query = parseQuery(c, operationQuery("webhooks.deliveries")) as PlatformQuery<"webhooks.deliveries">;
	const offset = cursorOffset(query.cursor);
	const conditions = [eq(webhookDeliveries.webhookId, hook.id)];
	if (query.test !== undefined) conditions.push(eq(webhookDeliveries.test, query.test));
	const rows = await db
		.select()
		.from(webhookDeliveries)
		.where(and(...conditions))
		.orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
		.limit(query.limit + 1)
		.offset(offset)
		.all();
	const page = offsetPage(rows.map(toDelivery), query.limit, offset);
	return c.json(page satisfies ListResponse<WebhookDelivery>);
});
