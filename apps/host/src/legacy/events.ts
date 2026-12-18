import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { EVENT_TYPES } from "#shared/api.ts";
import { folderIdSubtreeSql } from "../../../worker/api/folder-scope.ts";
import { buildPrincipal } from "../../../worker/api/key-scope.ts";
import { getDb } from "../../../worker/db/client.ts";
import { events, users } from "../../../worker/db/schema.ts";
import { filterVisible, toKinemaEvents } from "../../../worker/events/visibility.ts";
import type { Pool } from "../db/pool.ts";
import { HostError } from "../db/repository.ts";
import type { SessionService } from "../security/sessions.ts";
import { LegacyDatabase } from "./database.ts";

/** No held transaction or browser playback state; every poll and send rechecks this device. */
export async function legacyEvents(
	pool: Pool,
	sessions: SessionService,
	request: Request,
	streams: Map<string, number>,
	deviceId: string,
): Promise<Response> {
	const url = new URL(request.url);
	const streaming = url.pathname.endsWith("/stream");
	const number = (text: string | null, fallback: number, max: number) => {
		if (text === null) return fallback;
		if (!/^\d{1,15}$/.test(text) || Number(text) > max)
			throw new HostError("invalid_query", "Invalid event cursor, limit or wait", 400);
		return Number(text);
	};
	const db = getDb({ DB: new LegacyDatabase(pool) } as unknown as Env);
	const from = streaming
		? (request.headers.get("last-event-id") ??
			url.searchParams.get("cursor") ??
			url.searchParams.get("after"))
		: (url.searchParams.get("cursor") ?? url.searchParams.get("after"));
	let cursor = number(from, 0, Number.MAX_SAFE_INTEGER);
	if (streaming && from === null)
		cursor = Number((await pool.query("SELECT COALESCE(MAX(id),0) AS id FROM events")).rows[0]?.id ?? 0);
	const limit = Math.max(1, number(url.searchParams.get("limit"), 100, 200));
	const wait = number(url.searchParams.get("wait"), 0, 25) * 1000;
	const types = url.searchParams.get("types")?.split(",").filter(Boolean);
	if (types?.some((type) => !EVENT_TYPES.includes(type as (typeof EVENT_TYPES)[number])))
		throw new HostError("invalid_query", "Unknown event type", 400);
	const authorized = async () => {
		const session = await sessions.authenticate(request);
		if (!(await pool.query("SELECT user_id FROM host_owner WHERE user_id=$1", [session.userId])).rows.length)
			throw new HostError("forbidden", "Owner access required", 403);
		const user = await db.select().from(users).where(eq(users.id, session.userId)).get();
		if (!user) throw new HostError("unauthenticated", "User not found", 401);
		return buildPrincipal(user, null);
	};
	await authorized();
	const page = async () => {
		const principal = await authorized();
		const rows = await db
			.select()
			.from(events)
			.where(
				and(
					gt(events.id, cursor),
					types?.length ? inArray(events.type, types) : undefined,
					url.searchParams.get("video") ? eq(events.videoId, url.searchParams.get("video")!) : undefined,
					url.searchParams.get("folder")
						? sql`${events.projectId} in (${folderIdSubtreeSql(url.searchParams.get("folder")!)})`
						: undefined,
				),
			)
			.orderBy(asc(events.id))
			.limit(limit);
		cursor = rows.at(-1)?.id ?? cursor;
		const data = await toKinemaEvents(db, await filterVisible(db, principal, rows));
		await authorized();
		return { data, nextCursor: String(cursor) };
	};
	if (!streaming) {
		const end = Date.now() + wait;
		let result = await page();
		while (!result.data.length && Date.now() < end && !request.signal.aborted) {
			await new Promise((resolve) => setTimeout(resolve, 250));
			result = await page();
		}
		return Response.json(result, { headers: sessions.securityHeaders() });
	}
	const headers = {
		...sessions.securityHeaders(),
		"Content-Type": "text/event-stream",
		"X-Accel-Buffering": "no",
	};
	// Reserve HTTP/1.1 connections for navigation even with older tabs holding streams open.
	const active = streams.get(deviceId) ?? 0;
	if (active >= 3) return new Response("retry: 15000\n\n", { headers });
	streams.set(deviceId, active + 1);
	const encoder = new TextEncoder();
	let cancelled = false;
	const release = () => {
		if (cancelled) return;
		cancelled = true;
		const count = streams.get(deviceId) ?? 0;
		if (count <= 1) streams.delete(deviceId);
		else streams.set(deviceId, count - 1);
	};
	const end = Date.now() + 600_000;
	let heartbeat = 0;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				while (!cancelled && !request.signal.aborted && Date.now() < end) {
					const result = await page();
					if (cancelled) return;
					if (result.data.length) {
						for (const event of result.data) {
							await authorized();
							if (cancelled) return;
							controller.enqueue(encoder.encode(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`));
						}
						return;
					}
					if (Date.now() >= heartbeat) {
						heartbeat = Date.now() + 15000;
						controller.enqueue(encoder.encode(": heartbeat\n\n"));
						return;
					}
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
				if (!cancelled) controller.close();
			} catch {
				if (!cancelled) controller.close();
			}
			release();
		},
		cancel: release,
	});
	return new Response(body, { headers });
}
