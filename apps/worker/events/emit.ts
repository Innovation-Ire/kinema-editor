// Records a domain event (shared/api.ts EVENT_TYPES) after a write: insert
// into `events`, wake live readers, then fan out to matching webhooks through
// WEBHOOK_QUEUE. Route handlers call emitEvent right where they already call
// signalVideo/signalTeam; code without a Hono context (Mux processing, cron)
// calls emitEventFromEnv. Neither ever throws into the caller.
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import type { EventType, KinemaEvent } from "#shared/api.ts";
import { afterResponse, chunk } from "../api/access.ts";
import { loadPrincipal, projectChain } from "../api/key-scope.ts";
import { type Db, getDb } from "../db/client.ts";
import { events, videos, webhooks } from "../db/schema.ts";
import type { AppEnv, Principal } from "../http.ts";
import { notifyForEvent } from "../notify/fanout.ts";
import { type EventRow, isEventVisible, VIDEO_KIND_FIELD } from "./visibility.ts";

export type EmitEventInput = {
	type: EventType;
	teamId: string;
	/** The folder the change happened in; null for team-level events. */
	folderId?: string | null;
	videoId?: string | null;
	commentId?: string | null;
	data: KinemaEvent["data"];
};

/** Who caused the event. null for system events (Mux processing, cron). */
export type EventActor = { userId: string; keyId: string | null } | null;

export type EmitEventFromEnvInput = EmitEventInput & { actor?: EventActor; now?: number };

/** Body of a WEBHOOK_QUEUE message: one delivery of one event to one webhook. */
export type WebhookQueueMessage = { webhookId: string; eventId: number };

/** Queues accept at most 100 messages per sendBatch. */
const SEND_BATCH_MAX = 100;

// ---------------------------------------------------------------------------
// In-isolate wake-up for long-polls and SSE streams. Readers in the isolate
// that wrote the event wake at once; readers elsewhere notice on their next
// D1 re-poll (see routes.ts). Waking is a hint only: readers always re-query.

const waiters = new Set<() => void>();

function wakeLocalReaders(): void {
	for (const wake of [...waiters]) wake();
}

/** Resolves after `ms`, on a new event in this isolate, or when `signal` aborts. */
export function waitForEvent(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted || ms <= 0) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			waiters.delete(done);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		waiters.add(done);
		signal?.addEventListener("abort", done);
	});
}

// ---------------------------------------------------------------------------

/** From a request: the actor is the calling principal. Runs in waitUntil. */
export function emitEvent(c: Context<AppEnv>, input: EmitEventInput): void {
	let actor: EventActor = null;
	try {
		// The auth middleware sets `principal`; `user` covers Access requests if it hasn't.
		const principal = c.get("principal") as Principal | undefined;
		const user = principal?.user ?? c.get("user");
		actor = user ? { userId: user.id, keyId: principal?.key?.id ?? null } : null;
	} catch (error) {
		console.error("events: could not read the actor", error);
	}
	afterResponse(c, emitEventFromEnv(c.env, c.get("db") ?? getDb(c.env), { ...input, actor }));
}

/**
 * Without a Hono context. Returns the new event id, or null if recording
 * failed (logged). Never throws; pass the promise to waitUntil or await it.
 */
export async function emitEventFromEnv(
	env: Env,
	db: Db,
	input: EmitEventFromEnvInput,
): Promise<number | null> {
	let row: EventRow;
	try {
		row = await insertEvent(db, input);
	} catch (error) {
		console.error("events: insert failed", input.type, error);
		return null;
	}
	wakeLocalReaders();
	try {
		await enqueueWebhookDeliveries(env, db, row);
	} catch (error) {
		console.error("events: webhook fan-out failed", row.id, row.type, error);
	}
	// The notifications inbox (apps/worker/notify/fanout.ts); never throws.
	await notifyForEvent(env, db, row, emitEventFromEnv);
	return row.id;
}

async function insertEvent(db: Db, input: EmitEventFromEnvInput): Promise<EventRow> {
	let projectId = input.folderId ?? null;
	const video = input.data.video as { kind?: unknown } | undefined;
	let videoKind = video?.kind === "cut" || video?.kind === "raw" ? video.kind : null;
	if (input.videoId && (!projectId || !videoKind)) {
		// Comment events and callers that only know the video: fill in folder and kind.
		const row = await db
			.select({ projectId: videos.projectId, kind: videos.kind })
			.from(videos)
			.where(eq(videos.id, input.videoId))
			.get();
		projectId ??= row?.projectId ?? null;
		videoKind ??= row?.kind ?? null;
	}
	const data: Record<string, unknown> = { ...input.data };
	if (videoKind) data[VIDEO_KIND_FIELD] = videoKind;
	return await db
		.insert(events)
		.values({
			teamId: input.teamId,
			type: input.type,
			createdAt: input.now ?? Date.now(),
			projectId,
			videoId: input.videoId ?? null,
			commentId: input.commentId ?? null,
			actorUserId: input.actor?.userId ?? null,
			actorKeyId: input.actor?.keyId ?? null,
			data,
		})
		.returning()
		.get();
}

/**
 * Enabled webhooks whose event types and folders match, and whose owner (as
 * the user, or bounded by the key that created the webhook) can see the event.
 */
export async function matchingWebhookIds(env: Env, db: Db, row: EventRow): Promise<string[]> {
	const candidates = (await db.select().from(webhooks).where(eq(webhooks.enabled, true)).all()).filter(
		(hook) => !hook.eventTypes || hook.eventTypes.includes(row.type),
	);
	if (candidates.length === 0) return [];

	let ancestry: Promise<Set<string>> | null = null;
	const principals = new Map<string, Promise<Principal | null>>();
	const matched = await Promise.all(
		candidates.map(async (hook) => {
			if (hook.folderIds) {
				const projectId = row.projectId;
				if (!projectId) return false;
				ancestry ??= projectChain(db, projectId).then((ids) => new Set([projectId, ...ids]));
				const chain = await ancestry;
				if (!hook.folderIds.some((id) => chain.has(id))) return false;
			}
			const principalKey = `${hook.ownerUserId}|${hook.createdByKeyId ?? ""}`;
			let principal = principals.get(principalKey);
			if (!principal) {
				principal = loadPrincipal(db, env, hook.ownerUserId, hook.createdByKeyId);
				principals.set(principalKey, principal);
			}
			const owner = await principal;
			return owner !== null && (await isEventVisible(db, owner, row));
		}),
	);
	return candidates.filter((_, i) => matched[i]).map((hook) => hook.id);
}

async function enqueueWebhookDeliveries(env: Env, db: Db, row: EventRow): Promise<void> {
	const ids = await matchingWebhookIds(env, db, row);
	for (const part of chunk(ids, SEND_BATCH_MAX)) {
		await env.WEBHOOK_QUEUE.sendBatch(
			part.map((webhookId) => ({ body: { webhookId, eventId: row.id } satisfies WebhookQueueMessage })),
		);
	}
}
