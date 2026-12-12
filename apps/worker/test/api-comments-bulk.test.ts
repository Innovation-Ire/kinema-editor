// POST /comments/bulk: create, resolve, reopen and delete in one transaction.
// Every item is validated before anything is written (one bad item fails the
// whole request and leaves the database untouched); dryRun validates and
// reports without writing; API-key scopes follow the body's parts and folder
// constraints cover every id the body names.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiKeySecretResponse, Scope } from "#shared/api.ts";
import type { BulkCommentsResult, Comment } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { comments, events } from "../db/schema.ts";
import {
	ADMIN,
	type CallOptions,
	call,
	json,
	MEMBER,
	resetTables,
	seedFolder,
	seedVideo,
	setup,
	VIEWER,
} from "./api-helpers.ts";

beforeEach(resetTables);

const API_HOST = "kinema-api.test";

async function errorCode(res: Response): Promise<string> {
	return ((await res.json()) as { error: { code: string } }).error.code;
}

async function createKey(
	body: { scopes?: Scope[]; constraints?: Record<string, unknown> } = {},
): Promise<ApiKeySecretResponse> {
	const res = await call("/api/keys", {
		method: "POST",
		body: { name: "Bulk agent", ...(body.scopes ? {} : { preset: "full" }), ...body },
	});
	const text = await res.text();
	if (res.status !== 200 && res.status !== 201) throw new Error(`POST /api/keys: ${res.status} ${text}`);
	return JSON.parse(text) as ApiKeySecretResponse;
}

function keyOptions(secret: string, options: CallOptions = {}): CallOptions {
	return { ...options, host: API_HOST, headers: { authorization: `Bearer ${secret}`, ...options.headers } };
}

function post(body: Record<string, unknown>, as = ADMIN) {
	return json<{ comment: Comment }>("/api/comments", { method: "POST", as, body }, 201).then(
		(r) => r.comment,
	);
}

function bulk(body: unknown, as = ADMIN, query = "") {
	return json<BulkCommentsResult>(`/api/comments/bulk${query}`, { method: "POST", as, body });
}

function bulkRaw(body: unknown, options: CallOptions = {}) {
	return call("/api/comments/bulk", { method: "POST", body, ...options });
}

/** Every comment row, by id, to prove a failed request wrote nothing. */
async function snapshot() {
	const rows = await getDb(env).select().from(comments).orderBy(comments.id);
	return rows.map((r) => `${r.id}:${r.resolved}:${r.updatedAt}`);
}

async function eventTypes(): Promise<string[]> {
	const rows = await getDb(env).select().from(events).orderBy(events.id);
	// notification.* events are the inbox's (apps/worker/notify/fanout.ts), not the comments'.
	return rows.map((r) => r.type).filter((type) => !type.startsWith("notification."));
}

async function world() {
	const people = await setup();
	const folder = await seedFolder(people.team.id, "Launch");
	const other = await seedFolder(people.team.id, "Other");
	const video = await seedVideo(folder, { title: "Cut" });
	const otherVideo = await seedVideo(other, { title: "Elsewhere" });
	return { ...people, folder, other, video, otherVideo };
}

describe("POST /comments/bulk", () => {
	it("creates, resolves, reopens and deletes in one call, one event per comment", async () => {
		const w = await world();
		const open = await post({ videoId: w.video, text: "open" });
		const closed = await post({ videoId: w.video, text: "closed" });
		await json(`/api/comments/${closed.id}`, { method: "PATCH", body: { resolved: true } });
		const doomed = await post({ videoId: w.video, text: "doomed" });
		const doomedReply = await post({ videoId: w.video, text: "reply", parentId: doomed.id });
		const doomedNested = await post({ videoId: w.video, text: "nested", parentId: doomedReply.id });
		await getDb(env).delete(events);

		const result = await bulk({
			create: [
				{ videoId: w.video, text: "frames", timecode: "00:00:12:12" },
				{ videoId: w.video, text: "span", range: { start: 3, end: 4 } },
				{ videoId: w.video, text: "reply", parentId: open.id },
			],
			resolve: [open.id],
			reopen: [closed.id],
			delete: [doomed.id, doomedNested.id],
		});
		expect(result.dryRun).toBe(false);
		expect(result.created.map((c) => [c.text, c.timestampSeconds, c.parentId])).toEqual([
			["frames", 12.5, null],
			["span", 3, null],
			["reply", 0, open.id],
		]);
		expect(result.created[1]?.range).toEqual({ start: 3, end: 4 });
		expect(result.resolved).toEqual([expect.objectContaining({ id: open.id, resolved: true })]);
		expect(result.reopened).toEqual([expect.objectContaining({ id: closed.id, resolved: false })]);
		expect(result.deleted.sort()).toEqual([doomed.id, doomedReply.id, doomedNested.id].sort());

		const rows = await getDb(env).select().from(comments);
		expect(rows).toHaveLength(2 + 3);
		expect(rows.find((r) => r.id === open.id)?.resolved).toBe(true);
		expect(rows.find((r) => r.id === closed.id)?.resolved).toBe(false);
		expect((await eventTypes()).sort()).toEqual(
			[
				"comment.created",
				"comment.created",
				"comment.created",
				"comment.resolved",
				"comment.reopened",
				"comment.deleted", // one per deleted thread; the nested delete rides along
			].sort(),
		);
		const deletedEvent = (await getDb(env).select().from(events)).find((e) => e.type === "comment.deleted");
		expect((deletedEvent?.data as { commentIds: string[] }).commentIds.sort()).toEqual(result.deleted.sort());
	});

	it("inserts many comments across statement chunks", async () => {
		const w = await world();
		const create = Array.from({ length: 40 }, (_, i) => ({
			videoId: w.video,
			text: `note ${i}`,
			timestampSeconds: i,
		}));
		const result = await bulk({ create });
		expect(result.created).toHaveLength(40);
		expect(await getDb(env).select().from(comments)).toHaveLength(40);
		expect(result.created.every((c) => c.author.via === null)).toBe(true);
	});

	it("is all or nothing: one bad item fails everything and writes nothing", async () => {
		const w = await world();
		const a = await post({ videoId: w.video, text: "a" });
		const b = await post({ videoId: w.video, text: "b" });
		await getDb(env).delete(events);
		const before = await snapshot();

		const cases: [unknown, number, string, RegExp?][] = [
			[
				{ resolve: [a.id, "missing-1"], create: [{ videoId: w.video, text: "x" }] },
				404,
				"not_found",
				/missing-1/,
			],
			[
				{
					create: [
						{ videoId: w.video, text: "x" },
						{ videoId: "no-video", text: "y" },
					],
				},
				404,
				"not_found",
				/no-video/,
			],
			[{ delete: [b.id], reopen: ["missing-2"] }, 404, "not_found", /missing-2/],
			[
				{
					create: [
						{ videoId: w.video, text: "ok" },
						{ videoId: w.video, text: "bad", timecode: "00:00:01:99" },
					],
				},
				400,
				"invalid_timecode",
				/create\.1/,
			],
			[
				{ create: [{ videoId: w.video, text: "x", parentId: "nope" }], resolve: [a.id] },
				400,
				"invalid_parent",
			],
			[{ create: [{ videoId: w.otherVideo, text: "x", parentId: a.id }] }, 400, "invalid_parent"],
			[{ resolve: [a.id], reopen: [a.id] }, 400, "invalid_body"],
			[{ resolve: [a.id], delete: [a.id] }, 400, "invalid_body"],
			[{ create: [{ videoId: w.video, text: "x", parentId: b.id }], delete: [b.id] }, 400, "invalid_parent"],
			[{}, 400, "invalid_body"],
		];
		for (const [body, status, code, message] of cases) {
			const res = await bulkRaw(body);
			const text = await res.text();
			expect(res.status, text).toBe(status);
			const error = (JSON.parse(text) as { error: { code: string; message: string } }).error;
			expect(error.code, text).toBe(code);
			if (message) expect(error.message).toMatch(message);
		}
		expect(await snapshot()).toEqual(before);
		expect(await eventTypes()).toEqual([]);
	});

	it("applies role rules per item before writing", async () => {
		const w = await world();
		const memberNote = await post({ videoId: w.video, text: "member's" }, MEMBER);
		const viewerNote = await post({ videoId: w.video, text: "viewer's" }, VIEWER);
		const before = await snapshot();

		// Viewers can post but can't resolve; the posts in the same request don't land either.
		const viewerResolve = await bulkRaw(
			{ create: [{ videoId: w.video, text: "x" }], resolve: [memberNote.id] },
			{ as: VIEWER },
		);
		expect(viewerResolve.status).toBe(403);
		expect(await errorCode(viewerResolve)).toBe("forbidden");
		// Members delete only their own.
		const memberDelete = await bulkRaw({ delete: [memberNote.id, viewerNote.id] }, { as: MEMBER });
		expect(memberDelete.status).toBe(403);
		const body = (await memberDelete.json()) as { error: { message: string; details: { id: string } } };
		expect(body.error.details.id).toBe(viewerNote.id);
		expect(await snapshot()).toEqual(before);

		// Viewers may post and delete their own; admins may delete anyone's.
		const viewerOk = await bulk(
			{ create: [{ videoId: w.video, text: "y" }], delete: [viewerNote.id] },
			VIEWER,
		);
		expect(viewerOk.created).toHaveLength(1);
		const adminOk = await bulk({ delete: [memberNote.id] });
		expect(adminOk.deleted).toEqual([memberNote.id]);
	});

	it("dryRun validates and reports without writing or emitting", async () => {
		const w = await world();
		const a = await post({ videoId: w.video, text: "a" });
		const reply = await post({ videoId: w.video, text: "r", parentId: a.id });
		const b = await post({ videoId: w.video, text: "b" });
		await getDb(env).delete(events);
		const before = await snapshot();
		const result = await bulk(
			{ create: [{ videoId: w.video, text: "new" }], resolve: [b.id], delete: [a.id] },
			ADMIN,
			"?dryRun=true",
		);
		expect(result.dryRun).toBe(true);
		expect(result.created.map((c) => c.text)).toEqual(["new"]);
		expect(result.resolved).toEqual([expect.objectContaining({ id: b.id, resolved: true })]);
		expect(result.deleted.sort()).toEqual([a.id, reply.id].sort());
		expect(await snapshot()).toEqual(before);
		expect(await eventTypes()).toEqual([]);
		// A dry run still fails on a bad id.
		const bad = await bulkRaw({ resolve: ["missing"] }, {});
		expect(bad.status).toBe(404);
		const badDry = await call("/api/comments/bulk?dryRun=true", {
			method: "POST",
			body: { resolve: ["missing"] },
		});
		expect(badDry.status).toBe(404);
	});

	it("returns comments already in the asked state unchanged, without events", async () => {
		const w = await world();
		const a = await post({ videoId: w.video, text: "a" });
		await bulk({ resolve: [a.id] });
		await getDb(env).delete(events);
		const [row] = await getDb(env).select().from(comments);
		const again = await bulk({ resolve: [a.id] });
		expect(again.resolved).toEqual([
			expect.objectContaining({ id: a.id, resolved: true, updatedAt: row?.updatedAt }),
		]);
		expect(await eventTypes()).toEqual([]);
	});
});

describe("POST /comments/bulk with API keys", () => {
	it("needs the scope of every part it uses", async () => {
		const w = await world();
		const a = await post({ videoId: w.video, text: "a" });
		const writer = await createKey({ scopes: ["comments:read", "comments:write"] });
		const created = await json<BulkCommentsResult>(
			"/api/comments/bulk",
			keyOptions(writer.secret, { method: "POST", body: { create: [{ videoId: w.video, text: "agent" }] } }),
		);
		expect(created.created[0]?.author.via).toMatchObject({ keyName: "Bulk agent" });
		for (const body of [
			{ resolve: [a.id] },
			{ delete: [a.id] },
			{ create: [{ videoId: w.video, text: "x" }], reopen: [a.id] },
		]) {
			const res = await call("/api/comments/bulk", keyOptions(writer.secret, { method: "POST", body }));
			expect(res.status).toBe(403);
			expect(await errorCode(res)).toBe("insufficient_scope");
		}
		const resolver = await createKey({ scopes: ["comments:read", "comments:resolve"] });
		const ok = await call(
			"/api/comments/bulk",
			keyOptions(resolver.secret, { method: "POST", body: { resolve: [a.id] } }),
		);
		expect(ok.status).toBe(200);
	});

	it("refuses any id outside a folder-limited key, writing nothing", async () => {
		const w = await world();
		const inside = await post({ videoId: w.video, text: "inside" });
		const outside = await post({ videoId: w.otherVideo, text: "outside" });
		const { secret } = await createKey({ constraints: { folderIds: [w.folder] } });
		const before = await snapshot();
		for (const body of [
			{ resolve: [inside.id, outside.id] },
			{ reopen: [outside.id] },
			{ delete: [outside.id] },
			{ resolve: [inside.id, "missing"] },
			{
				create: [
					{ videoId: w.video, text: "ok" },
					{ videoId: w.otherVideo, text: "no" },
				],
			},
			{ create: [{ videoId: w.video, text: "reply", parentId: outside.id }] },
		]) {
			const res = await call("/api/comments/bulk", keyOptions(secret, { method: "POST", body }));
			expect(res.status, JSON.stringify(body)).toBe(403);
			expect(await errorCode(res)).toBe("outside_key_constraints");
		}
		expect(await snapshot()).toEqual(before);
		const ok = await json<BulkCommentsResult>(
			"/api/comments/bulk",
			keyOptions(secret, { method: "POST", body: { resolve: [inside.id] } }),
		);
		expect(ok.resolved.map((c) => c.id)).toEqual([inside.id]);
	});
});
