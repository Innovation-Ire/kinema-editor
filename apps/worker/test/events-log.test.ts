import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { EventListResponse, KinemaEvent, Scope } from "#shared/api.ts";
import { buildPrincipal } from "../api/key-scope.ts";
import { getDb } from "../db/client.ts";
import { auditLog, events, users, webhookDeliveries } from "../db/schema.ts";
import { type EmitEventFromEnvInput, emitEvent, emitEventFromEnv } from "../events/emit.ts";
import {
	AUDIT_RETENTION_MS,
	DELIVERY_RETENTION_MS,
	EVENT_RETENTION_MS,
	pruneAuditLog,
	pruneEventLog,
} from "../events/retention.ts";
import { VIDEO_KIND_FIELD } from "../events/visibility.ts";
import type { AppEnv } from "../http.ts";
import {
	ADMIN,
	call,
	json,
	MEMBER,
	resetTables,
	seedApiKey,
	seedFolder,
	seedVideo,
	setup,
	userId,
	VIEWER,
} from "./api-helpers.ts";

const db = getDb(env);

/** An API key row for `email`; returns the bearer token. */
async function createKey(
	email: string,
	scopes: Scope[],
	folderIds: string[] | null = null,
	videoKinds: ("cut" | "raw")[] | null = null,
): Promise<string> {
	return (await seedApiKey(email, { scopes, folderIds, videoKinds, name: "test key" })).token;
}

async function emit(
	input: Omit<EmitEventFromEnvInput, "data"> & { data?: KinemaEvent["data"] },
): Promise<number> {
	const id = await emitEventFromEnv(env, db, { data: {}, ...input });
	if (id === null) throw new Error("emit failed");
	return id;
}

function bearer(token: string) {
	return { headers: { authorization: `Bearer ${token}` } };
}

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("event log", () => {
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

	it("emitEventFromEnv records a row with folder and video kind filled in", async () => {
		const video = await seedVideo(folderA, { kind: "raw" });
		const id = await emit({ type: "comment.created", teamId, videoId: video, commentId: "c1" });
		const row = await db.select().from(events).where(eq(events.id, id)).get();
		expect(row).toMatchObject({ type: "comment.created", teamId, projectId: folderA, videoId: video });
		expect(row?.data[VIDEO_KIND_FIELD]).toBe("raw");

		// The internal field never leaves the Worker, and the API says folderId.
		const { data } = await json<EventListResponse>("/api/events");
		expect(data).toHaveLength(1);
		expect(data[0]?.data).toEqual({});
		expect(data[0]?.actor).toBeNull();
		expect(data[0]?.folderId).toBe(folderA);
		expect(data[0]).not.toHaveProperty("projectId");
	});

	it("emitEvent records the calling principal as actor, in waitUntil", async () => {
		const admin = await db.select().from(users).where(eq(users.email, ADMIN)).get();
		if (!admin) throw new Error("no admin");
		const app = new Hono<AppEnv>();
		app.post("/x", (c) => {
			c.set("db", db);
			c.set("principal", buildPrincipal(admin, null));
			emitEvent(c, { type: "folder.updated", teamId, folderId: folderA, data: { folder: { id: folderA } } });
			return c.json({ ok: true });
		});
		const ctx = createExecutionContext();
		const res = await app.request("https://localhost/x", { method: "POST" }, env, ctx);
		expect(res.status).toBe(200);
		await waitOnExecutionContext(ctx);

		const { data } = await json<EventListResponse>("/api/events");
		expect(data).toHaveLength(1);
		expect(data[0]).toMatchObject({
			type: "folder.updated",
			folderId: folderA,
			actor: { user: { id: admin.id, email: ADMIN }, keyId: null },
			data: { folder: { id: folderA } },
		});
	});

	it("pages ascending with nextCursor (always set) and filters by type", async () => {
		const ids = [
			await emit({ type: "folder.created", teamId, folderId: folderA }),
			await emit({ type: "comment.created", teamId, folderId: folderA }),
			await emit({ type: "folder.updated", teamId, folderId: folderA }),
		];
		const first = await json<EventListResponse>("/api/events?limit=2");
		expect(first.data.map((e) => e.id)).toEqual(ids.slice(0, 2));
		expect(first.nextCursor).toBe(String(ids[1]));
		const second = await json<EventListResponse>(`/api/events?cursor=${first.nextCursor}&limit=2`);
		expect(second.data.map((e) => e.id)).toEqual([ids[2]]);
		const empty = await json<EventListResponse>(`/api/events?cursor=${second.nextCursor}`);
		expect(empty).toEqual({ data: [], nextCursor: second.nextCursor });
		// `after` is an alias of cursor.
		const viaAfter = await json<EventListResponse>(`/api/events?after=${ids[0]}`);
		expect(viaAfter.data.map((e) => e.id)).toEqual(ids.slice(1));
		// An empty log still has a cursor.
		await db.delete(events);
		expect(await json<EventListResponse>("/api/events")).toEqual({ data: [], nextCursor: "0" });
	});

	it("filters by type, video and folder subtree", async () => {
		const child = await seedFolder(teamId, "A child", folderA);
		const video = await seedVideo(child);
		const other = await seedVideo(folderB);
		const inA = await emit({ type: "folder.created", teamId, folderId: folderA });
		const onVideo = await emit({ type: "video.updated", teamId, videoId: video });
		const onOther = await emit({ type: "video.updated", teamId, videoId: other });
		const created = await emit({ type: "folder.updated", teamId, folderId: folderA });
		await emit({ type: "team.updated", teamId });

		const typed = await json<EventListResponse>("/api/events?types=folder.created,folder.updated");
		expect(typed.data.map((e) => e.id)).toEqual([inA, created]);
		const byVideo = await json<EventListResponse>(`/api/events?video=${video}`);
		expect(byVideo.data.map((e) => e.id)).toEqual([onVideo]);
		const underA = await json<EventListResponse>(`/api/events?folder=${folderA}`);
		expect(underA.data.map((e) => e.id)).toEqual([inA, onVideo, created]);
		const inB = await json<EventListResponse>(`/api/events?folder=${folderB}&types=video.updated`);
		expect(inB.data.map((e) => e.id)).toEqual([onOther]);
		// The cursor still moves to the end of what was scanned.
		expect(Number(inB.nextCursor)).toBeGreaterThanOrEqual(onOther);
	});

	it("rejects bad filters, cursors and waits", async () => {
		const bad = await call("/api/events?types=folder.exploded");
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_query");
		for (const cursor of ["-1", "abc", "1.5"]) {
			const res = await call(`/api/events?cursor=${cursor}`);
			expect(res.status, cursor).toBe(400);
			expect(await errorCode(res)).toBe("invalid_cursor");
		}
		const wait = await call("/api/events?wait=26");
		expect(wait.status).toBe(400);
		expect(await errorCode(wait)).toBe("invalid_query");
		expect((await call("/api/events?limit=201")).status).toBe(400);
	});

	it("long-poll returns as soon as a new event arrives", async () => {
		const cursor = await emit({ type: "folder.created", teamId, folderId: folderA });
		const started = Date.now();
		const pending = json<EventListResponse>(`/api/events?cursor=${cursor}&wait=20`);
		await new Promise((resolve) => setTimeout(resolve, 150));
		const next = await emit({ type: "folder.updated", teamId, folderId: folderA });
		const result = await pending;
		expect(result.data.map((e) => e.id)).toEqual([next]);
		expect(Date.now() - started).toBeLessThan(5000);
	});

	it("long-poll gives up after `wait` seconds with the cursor unchanged", async () => {
		const cursor = await emit({ type: "folder.created", teamId, folderId: folderA });
		const started = Date.now();
		const result = await json<EventListResponse>(`/api/events?cursor=${cursor}&wait=1`);
		expect(result).toEqual({ data: [], nextCursor: String(cursor) });
		expect(Date.now() - started).toBeGreaterThanOrEqual(900);
	});

	async function readFrames(res: Response) {
		const reader = res.body?.getReader();
		if (!reader) throw new Error("no body");
		const decoder = new TextDecoder();
		let buffer = "";
		const frames: { id: string; data: KinemaEvent }[] = [];
		async function readUntil(count: number) {
			const deadline = Date.now() + 5000;
			while (frames.length < count) {
				if (Date.now() > deadline) throw new Error(`timed out; got ${buffer}`);
				const { value, done } = await (reader as ReadableStreamDefaultReader<Uint8Array>).read();
				if (done) throw new Error("stream ended");
				buffer += decoder.decode(value, { stream: true });
				let end = buffer.indexOf("\n\n");
				while (end !== -1) {
					const frame = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					const lines = frame.split("\n");
					const id = lines.find((l) => l.startsWith("id: "))?.slice(4);
					const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
					if (id && data) frames.push({ id, data: JSON.parse(data) as KinemaEvent });
					end = buffer.indexOf("\n\n");
				}
			}
		}
		return { frames, readUntil, cancel: () => reader.cancel() };
	}

	it("SSE replays from Last-Event-ID, then pushes live events", async () => {
		const first = await emit({ type: "folder.created", teamId, folderId: folderA });
		const second = await emit({ type: "folder.updated", teamId, folderId: folderA });
		const res = await call("/api/events/stream", { headers: { "last-event-id": String(first - 1) } });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		const stream = await readFrames(res);
		await stream.readUntil(2);
		expect(stream.frames.map((f) => f.id)).toEqual([String(first), String(second)]);
		expect(stream.frames[1]?.data).toMatchObject({
			id: second,
			type: "folder.updated",
			teamId,
			folderId: folderA,
		});

		const live = await emit({ type: "comment.created", teamId, folderId: folderA });
		await stream.readUntil(3);
		expect(stream.frames[2]?.id).toBe(String(live));
		await stream.cancel();
	});

	it("SSE takes the same filters as the list", async () => {
		const video = await seedVideo(folderB);
		await emit({ type: "folder.created", teamId, folderId: folderA });
		const wanted = await emit({ type: "video.updated", teamId, videoId: video });
		const res = await call(`/api/events/stream?cursor=0&folder=${folderB}`);
		const stream = await readFrames(res);
		await stream.readUntil(1);
		expect(stream.frames.map((f) => f.id)).toEqual([String(wanted)]);
		const live = await emit({ type: "video.updated", teamId, videoId: video });
		await emit({ type: "folder.updated", teamId, folderId: folderA });
		await stream.readUntil(2);
		expect(stream.frames.map((f) => f.id)).toEqual([String(wanted), String(live)]);
		await stream.cancel();
		expect((await call("/api/events/stream?cursor=nope")).status).toBe(400);
	});

	it("an API key sees only its folders, its scopes' areas, and no team-level events", async () => {
		const child = await seedFolder(teamId, "A child", folderA);
		const inA = await emit({ type: "folder.created", teamId, folderId: folderA });
		await emit({ type: "folder.created", teamId, folderId: folderB });
		const inChild = await emit({ type: "video.created", teamId, folderId: child });
		await emit({ type: "comment.created", teamId, folderId: folderA }); // no comments:read
		await emit({ type: "member.updated", teamId }); // team-level
		await emit({ type: "team.updated", teamId }); // team-level

		const token = await createKey(ADMIN, ["events:read", "folders:read", "videos:read"], [folderA]);
		const result = await json<EventListResponse>("/api/events", bearer(token));
		expect(result.data.map((e) => e.id)).toEqual([inA, inChild]);
		// The cursor moves past events the key can't see.
		const all = await db.select({ id: events.id }).from(events).all();
		expect(result.nextCursor).toBe(String(Math.max(...all.map((r) => r.id))));
		// A folder filter outside its folders matches nothing.
		const outside = await json<EventListResponse>(`/api/events?folder=${folderB}`, bearer(token));
		expect(outside.data).toEqual([]);
	});

	it("a kind-limited key doesn't see events about other kinds", async () => {
		const cut = await seedVideo(folderA, { kind: "cut" });
		const raw = await seedVideo(folderA, { kind: "raw" });
		const onCut = await emit({ type: "video.updated", teamId, videoId: cut });
		await emit({ type: "video.updated", teamId, videoId: raw });
		const token = await createKey(ADMIN, ["events:read", "videos:read"], null, ["cut"]);
		const result = await json<EventListResponse>("/api/events", bearer(token));
		expect(result.data.map((e) => e.id)).toEqual([onCut]);
	});

	it("team events need team:read", async () => {
		const teamEvent = await emit({ type: "team.updated", teamId, data: { team: { id: teamId } } });
		const withTeam = await createKey(ADMIN, ["events:read", "team:read"]);
		const without = await createKey(ADMIN, ["events:read", "folders:read"]);
		expect((await json<EventListResponse>("/api/events", bearer(withTeam))).data.map((e) => e.id)).toEqual([
			teamEvent,
		]);
		expect((await json<EventListResponse>("/api/events", bearer(without))).data).toEqual([]);
	});

	it("key events go only to admins and the key's owner", async () => {
		const adminId = await userId(ADMIN);
		await emit({
			type: "key.created",
			teamId,
			data: { key: { owner: { id: adminId } } as KinemaEvent["data"]["key"] },
		});
		expect((await json<EventListResponse>("/api/events")).data).toHaveLength(1);
		expect((await json<EventListResponse>("/api/events", { as: MEMBER })).data).toHaveLength(0);
		expect((await json<EventListResponse>("/api/events", { as: VIEWER })).data).toHaveLength(0);
	});

	it("prunes events after 90 days and deliveries after 30", async () => {
		const now = Date.now();
		await emit({ type: "folder.created", teamId, now: now - EVENT_RETENTION_MS - 1 });
		const kept = await emit({ type: "folder.created", teamId, now: now - EVENT_RETENTION_MS + 60_000 });
		const delivery = { webhookId: "w", eventId: kept, eventType: "folder.created", attempt: 1 };
		await db.insert(webhookDeliveries).values([
			{ id: "old", ...delivery, createdAt: now - DELIVERY_RETENTION_MS - 1 },
			{ id: "new", ...delivery, createdAt: now - 1000 },
		]);
		expect(await pruneEventLog(db, now)).toEqual({ events: 1, deliveries: 1 });
		expect((await db.select().from(events).all()).map((e) => e.id)).toEqual([kept]);
		expect((await db.select().from(webhookDeliveries).all()).map((d) => d.id)).toEqual(["new"]);
	});

	it("prunes audit entries after a year", async () => {
		const now = Date.now();
		const entry = {
			userId: "u",
			operation: "folders.create",
			method: "POST",
			path: "/api/folders",
			status: 201,
			targetIds: [],
		};
		await db.insert(auditLog).values([
			{ ...entry, createdAt: now - AUDIT_RETENTION_MS - 1 },
			{ ...entry, createdAt: now - AUDIT_RETENTION_MS + 60_000 },
		]);
		expect(await pruneAuditLog(db, now)).toBe(1);
		expect(await db.select().from(auditLog).all()).toHaveLength(1);
	});
});
