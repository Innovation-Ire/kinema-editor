// Comments: the team-wide list (every filter, sorts, paging, expand), create
// (timecodes, ranges, drawings, replies, author.via), GET by id, PATCH (author
// and role rules, If-Match, events) and DELETE (replies, dryRun), plus API-key
// scopes and folder constraints. Bulk is in api-comments-bulk.test.ts.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Annotation } from "#shared/annotations.ts";
import type { ApiKeySecretResponse, Scope } from "#shared/api.ts";
import type { Comment, CommentExpanded, DeleteResult, ListResponse } from "#shared/contract.ts";
import { getDb } from "../db/client.ts";
import { comments, events, users, videos } from "../db/schema.ts";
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

/** A key from POST /api/keys as an Access user (full preset unless scopes are given). */
async function createKey(
	body: { name?: string; scopes?: Scope[]; constraints?: Record<string, unknown> } = {},
): Promise<ApiKeySecretResponse> {
	const res = await call("/api/keys", {
		method: "POST",
		body: { name: "Review agent", ...(body.scopes ? {} : { preset: "full" }), ...body },
	});
	const text = await res.text();
	if (res.status !== 200 && res.status !== 201) throw new Error(`POST /api/keys: ${res.status} ${text}`);
	return JSON.parse(text) as ApiKeySecretResponse;
}

/** Call options for a bearer-key request to the API host. */
function keyOptions(secret: string, options: CallOptions = {}): CallOptions {
	return { ...options, host: API_HOST, headers: { authorization: `Bearer ${secret}`, ...options.headers } };
}

type List = ListResponse<CommentExpanded>;

function post(body: Record<string, unknown>, as = ADMIN) {
	return json<{ comment: Comment }>("/api/comments", { method: "POST", as, body }, 201).then(
		(r) => r.comment,
	);
}

function list(query: string, options: CallOptions = {}) {
	return json<List>(`/api/comments${query ? `?${query}` : ""}`, options);
}

function patch(id: string, body: Record<string, unknown>, as = ADMIN, headers: Record<string, string> = {}) {
	return call(`/api/comments/${id}`, { method: "PATCH", as, body, headers });
}

async function setCreatedAt(id: string, createdAt: number) {
	await getDb(env).update(comments).set({ createdAt }).where(eq(comments.id, id));
}

async function world() {
	const people = await setup();
	const folder = await seedFolder(people.team.id, "Launch");
	const sub = await seedFolder(people.team.id, "Day 1", folder);
	const other = await seedFolder(people.team.id, "Other");
	const video = await seedVideo(folder, { title: "Cut v1" });
	return { ...people, folder, sub, other, video };
}

const ARROW: Annotation = {
	v: 1,
	shapes: [{ type: "arrow", color: "red", width: 0.004, from: [0.1, 0.1], to: [0.5, 0.5] }],
};

describe("POST /comments", () => {
	it("places notes by seconds, timecode, range, parent, or 0, and echoes a timecode", async () => {
		const w = await world();
		const seconds = await post({ videoId: w.video, text: "secs", timestampSeconds: 2.5 });
		expect(seconds).toMatchObject({ timestampSeconds: 2.5, timecode: "00:00:02:12", parentId: null });
		const frames = await post({ videoId: w.video, text: "frames", timecode: "00:00:12:12" });
		expect(frames).toMatchObject({ timestampSeconds: 12.5, timecode: "00:00:12:12" });
		const millis = await post({ videoId: w.video, text: "ms", timecode: "00:01:02.500" });
		expect(millis.timestampSeconds).toBe(62.5);
		const short = await post({ videoId: w.video, text: "mm:ss", timecode: "01:30" });
		expect(short.timestampSeconds).toBe(90);
		// Three parts are mm:ss:ff, the shape the app shows.
		const threePart = await post({ videoId: w.video, text: "mm:ss:ff", timecode: "01:30:12" });
		expect(threePart).toMatchObject({ timestampSeconds: 90.5, timecode: "00:01:30:12" });
		const ranged = await post({ videoId: w.video, text: "span", range: { start: 4, end: 6.5 } });
		expect(ranged).toMatchObject({ timestampSeconds: 4, range: { start: 4, end: 6.5 } });
		const both = await post({
			videoId: w.video,
			text: "both",
			timestampSeconds: 5,
			range: { start: 4, end: 6 },
		});
		expect(both.timestampSeconds).toBe(5);
		const reply = await post({ videoId: w.video, text: "reply", parentId: frames.id });
		expect(reply).toMatchObject({ parentId: frames.id, timestampSeconds: 12.5 });
		const zero = await post({ videoId: w.video, text: "zero" });
		expect(zero).toMatchObject({
			timestampSeconds: 0,
			videoId: w.video,
			stackId: w.video,
			folderId: w.folder,
			resolved: false,
			editedAt: null,
			range: null,
			annotation: null,
			etag: String(zero.updatedAt),
		});
	});

	it("rejects bad timecodes with invalid_timecode", async () => {
		const w = await world();
		// seedVideo defaults a null frame rate to 24, so clear it directly.
		const noRate = await seedVideo(w.folder);
		await getDb(env).update(videos).set({ frameRate: null }).where(eq(videos.id, noRate));
		for (const [videoId, timecode] of [
			[w.video, "00:00:01:24"], // frames past 24 fps
			[w.video, "00:61:00"], // seconds past 59 (three parts are mm:ss:ff)
			[noRate, "00:00:01:05"], // frames without a known frame rate
		] as const) {
			const res = await call("/api/comments", { method: "POST", body: { videoId, text: "x", timecode } });
			expect(res.status, timecode).toBe(400);
			expect(await errorCode(res)).toBe("invalid_timecode");
		}
		// Milliseconds work without a frame rate, and echo as HH:MM:SS.mmm.
		const ok = await post({ videoId: noRate, text: "ms", timecode: "00:00:01.250" });
		expect(ok).toMatchObject({ timestampSeconds: 1.25, timecode: "00:00:01.250" });
		const malformed = await call("/api/comments", {
			method: "POST",
			body: { videoId: w.video, text: "x", timecode: "soon" },
		});
		expect(malformed.status).toBe(400);
		expect(await errorCode(malformed)).toBe("invalid_body");
	});

	it("keeps replies on the same video and 404s a missing video", async () => {
		const w = await world();
		const otherVideo = await seedVideo(w.folder);
		const parent = await post({ videoId: otherVideo, text: "elsewhere" });
		for (const parentId of [parent.id, "missing"]) {
			const res = await call("/api/comments", {
				method: "POST",
				body: { videoId: w.video, text: "x", parentId },
			});
			expect(res.status).toBe(400);
			expect(await errorCode(res)).toBe("invalid_parent");
		}
		const missing = await call("/api/comments", { method: "POST", body: { videoId: "nope", text: "x" } });
		expect(missing.status).toBe(404);
		const empty = await call("/api/comments", { method: "POST", body: { videoId: w.video, text: "  " } });
		expect(empty.status).toBe(400);
		const backwards = await call("/api/comments", {
			method: "POST",
			body: { videoId: w.video, text: "x", range: { start: 5, end: 4 } },
		});
		expect(backwards.status).toBe(400);
	});

	it("stores ranges and drawings, and refuses oversized or invalid drawings", async () => {
		const w = await world();
		const created = await post({
			videoId: w.video,
			text: "look",
			range: { start: 1, end: 2 },
			annotation: ARROW,
		});
		expect(created).toMatchObject({ range: { start: 1, end: 2 }, annotation: ARROW });
		const { comment } = await json<{ comment: Comment }>(`/api/comments/${created.id}`);
		expect(comment.annotation).toEqual(ARROW);

		// 4 pens of 1,900 points each: well over 64 KB of JSON, though every shape is valid.
		const points = Array.from({ length: 1_900 }, (_, i) => [(i % 1000) / 1000, 0.123_456]);
		const huge = {
			v: 1,
			shapes: Array.from({ length: 4 }, () => ({ type: "pen", color: "red", width: 0.004, points })),
		};
		const tooBig = await call("/api/comments", {
			method: "POST",
			body: { videoId: w.video, text: "x", annotation: huge },
		});
		expect(tooBig.status).toBe(400);
		const body = (await tooBig.json()) as { error: { code: string; message: string } };
		expect(body.error.code).toBe("invalid_body");
		expect(body.error.message).toMatch(/limit is 65536/);

		const offFrame = await call("/api/comments", {
			method: "POST",
			body: {
				videoId: w.video,
				text: "x",
				annotation: {
					v: 1,
					shapes: [{ type: "rect", color: "red", width: 0.004, x: 2, y: 0, w: 0.1, h: 0.1 }],
				},
			},
		});
		expect(offFrame.status).toBe(400);
		expect((await list("")).data).toHaveLength(1);
	});

	it("keeps a drawing on a reply through create, GET and the list", async () => {
		const w = await world();
		const top = await post({ videoId: w.video, text: "top", timestampSeconds: 3 });
		const reply = await post({ videoId: w.video, text: "here", parentId: top.id, annotation: ARROW });
		expect(reply).toMatchObject({ parentId: top.id, annotation: ARROW, timestampSeconds: 3 });
		const { comment } = await json<{ comment: Comment }>(`/api/comments/${reply.id}`);
		expect(comment.annotation).toEqual(ARROW);
		const listed = await list(`video=${w.video}`);
		expect(listed.data.find((c) => c.id === reply.id)?.annotation).toEqual(ARROW);
		const thread = await list(`video=${w.video}&topLevel=true&expand=replies&sort=time`);
		expect(thread.data.map((c) => c.id)).toEqual([top.id]);
		expect(thread.data[0]?.replies?.data[0]?.annotation).toEqual(ARROW);
	});

	it("marks API-key comments with author.via and Access ones with null", async () => {
		const w = await world();
		const human = await post({ videoId: w.video, text: "human" });
		expect(human.author).toMatchObject({ id: w.admin.id, via: null });
		const { secret, key } = await createKey({ name: "Review agent" });
		const { comment } = await json<{ comment: Comment }>(
			"/api/comments",
			keyOptions(secret, { method: "POST", body: { videoId: w.video, text: "agent" } }),
			201,
		);
		const via = { keyId: key.id, keyName: "Review agent" };
		expect(comment.author).toMatchObject({ id: w.admin.id, via });
		await setCreatedAt(human.id, 1_000);
		const listed = await list(`video=${w.video}&sort=created`);
		expect(listed.data.map((c) => c.author.via)).toEqual([null, via]);
	});

	it("lets viewers comment and emits comment.created with the comment", async () => {
		const w = await world();
		const created = await post({ videoId: w.video, text: "viewer note" }, VIEWER);
		expect(created.author).toMatchObject({ id: w.viewer.id });
		const rows = await getDb(env).select().from(events);
		const event = rows.find((row) => row.type === "comment.created");
		expect(event).toMatchObject({ commentId: created.id, videoId: w.video, projectId: w.folder });
		expect((event?.data as { comment: Comment }).comment.id).toBe(created.id);
	});
});

describe("GET /comments filters", () => {
	it("filters by video, stack, folder and ancestor", async () => {
		const w = await world();
		const v2 = await seedVideo(w.folder, { stackId: w.video, versionNumber: 2 });
		const v2warm = await seedVideo(w.folder, { stackId: w.video, versionNumber: 2, variant: "Warm" });
		const inSub = await seedVideo(w.sub);
		const outside = await seedVideo(w.other);
		const on = async (videoId: string, text: string) => (await post({ videoId, text })).id;
		const c1 = await on(w.video, "v1");
		const c2 = await on(v2, "v2");
		const c3 = await on(v2warm, "warm");
		const c4 = await on(inSub, "sub");
		const c5 = await on(outside, "outside");
		const ids = async (query: string) => (await list(query)).data.map((c) => c.id).sort();

		expect(await ids(`video=${v2}`)).toEqual([c2]);
		expect(await ids(`stack=${w.video}`)).toEqual([c1, c2, c3].sort());
		expect(await ids(`stack=${v2warm}`)).toEqual([c1, c2, c3].sort()); // any video id in the stack
		expect(await ids(`folder=${w.folder}`)).toEqual([c1, c2, c3].sort());
		expect(await ids(`ancestor=${w.folder}`)).toEqual([c1, c2, c3, c4].sort());
		expect(await ids(`ancestor=${w.sub}`)).toEqual([c4]);
		expect(await ids("")).toEqual([c1, c2, c3, c4, c5].sort());
		expect(await ids("folder=nope")).toEqual([]);
		const withVideo = await list(`video=${v2warm}&expand=video`);
		expect(withVideo.data[0]?.video).toMatchObject({
			id: v2warm,
			variant: "Warm",
			unresolvedCommentCount: 1,
		});
	});

	it("judges status per thread: replies follow their top-level comment", async () => {
		const w = await world();
		const open = await post({ videoId: w.video, text: "open" });
		const openReply = await post({ videoId: w.video, text: "open reply", parentId: open.id });
		const done = await post({ videoId: w.video, text: "done" });
		const doneReply = await post({ videoId: w.video, text: "done reply", parentId: done.id });
		const doneNested = await post({ videoId: w.video, text: "nested", parentId: doneReply.id });
		expect((await patch(done.id, { resolved: true })).status).toBe(200);
		// Resolving a reply doesn't move it out of its open thread.
		expect((await patch(openReply.id, { resolved: true })).status).toBe(200);

		const ids = async (query: string) => (await list(query)).data.map((c) => c.id).sort();
		expect(await ids("status=open")).toEqual([open.id, openReply.id].sort());
		expect(await ids("status=resolved")).toEqual([done.id, doneReply.id, doneNested.id].sort());
		expect(await ids("status=resolved&topLevel=true")).toEqual([done.id]);
		expect(await ids("topLevel=false")).toEqual([openReply.id, doneReply.id, doneNested.id].sort());
		const bad = await call("/api/comments?status=closed");
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_query");
	});

	it("filters by author, mentions, after and text", async () => {
		const w = await world();
		await getDb(env).update(users).set({ name: "Ada Lovelace" }).where(eq(users.id, w.member.id));
		const mine = await post({ videoId: w.video, text: "admin note" });
		const byMember = await post({ videoId: w.video, text: "member note" }, MEMBER);
		const byName = await post({ videoId: w.video, text: "cc @ada lovelace on the grade" });
		const byEmail = await post({ videoId: w.video, text: "@MEMBER please check" }); // member@example.com
		const notMention = await post({ videoId: w.video, text: "Ada Lovelace without the at" });
		const wildcard = await post({ videoId: w.video, text: "100% done_now" });
		await setCreatedAt(mine.id, 1_000);
		await setCreatedAt(byMember.id, 2_000);
		const ids = async (query: string, as = ADMIN) => (await list(query, { as })).data.map((c) => c.id).sort();

		expect(await ids(`author=${w.member.id}`)).toEqual([byMember.id]);
		expect(await ids("author=me", MEMBER)).toEqual([byMember.id]);
		expect(await ids("mentions=me", MEMBER)).toEqual([byName.id, byEmail.id].sort());
		expect(await ids(`mentions=${w.member.id}`)).toEqual([byName.id, byEmail.id].sort());
		expect(await ids("mentions=me")).toEqual([]); // nobody mentions the admin
		expect(await ids("mentions=nobody")).toEqual([]);
		const after = await ids("after=1500");
		expect(after).not.toContain(mine.id);
		expect(after).toContain(byMember.id);
		expect(await ids("q=MEMBER NOTE")).toEqual([byMember.id]);
		// LIKE wildcards are literal.
		expect(await ids("q=%25")).toEqual([wildcard.id]);
		expect(await ids("q=e_n")).toEqual([wildcard.id]);
		expect(await ids("q=lovelace")).toEqual([byName.id, notMention.id].sort());
	});
});

describe("GET /comments sorting, paging and expand", () => {
	async function timeline() {
		const w = await world();
		const rows = [
			["a", 30, 1_000],
			["b", 10, 2_000],
			["c", 20, 3_000],
			["d", 10, 4_000],
		] as const;
		for (const [text, timestampSeconds, createdAt] of rows) {
			const created = await post({ videoId: w.video, text, timestampSeconds });
			await setCreatedAt(created.id, createdAt);
		}
		return w;
	}

	it("sorts newest first by default, oldest first, or by time", async () => {
		await timeline();
		const texts = async (query: string) => (await list(query)).data.map((x) => x.text);
		expect(await texts("")).toEqual(["d", "c", "b", "a"]);
		expect(await texts("sort=created")).toEqual(["a", "b", "c", "d"]);
		expect(await texts("sort=time")).toEqual(["b", "d", "c", "a"]);
		expect((await call("/api/comments?sort=random")).status).toBe(400);
	});

	it("pages with limit and an opaque cursor", async () => {
		await timeline();
		const seen: string[] = [];
		let cursor: string | null = null;
		let pages = 0;
		do {
			const page: List = await list(`sort=created&limit=3${cursor ? `&cursor=${cursor}` : ""}`);
			seen.push(...page.data.map((x) => x.text));
			cursor = page.nextCursor;
			pages++;
		} while (cursor);
		expect(seen).toEqual(["a", "b", "c", "d"]);
		expect(pages).toBe(2);
		const exact = await list("limit=4");
		expect(exact.nextCursor).toBeNull();
		const bad = await call("/api/comments?cursor=garbage!");
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_cursor");
		expect((await call("/api/comments?limit=500")).status).toBe(400);
	});

	it("inlines replies (any depth) under top-level comments only", async () => {
		const w = await world();
		const top = await post({ videoId: w.video, text: "top" });
		const r1 = await post({ videoId: w.video, text: "r1", parentId: top.id });
		const r2 = await post({ videoId: w.video, text: "r2", parentId: r1.id });
		await setCreatedAt(r1.id, Date.now() + 1);
		await setCreatedAt(r2.id, Date.now() + 2);
		const page = await list("expand=replies&sort=created");
		const topRow = page.data.find((x) => x.id === top.id);
		expect(topRow?.replies?.data.map((r) => r.id)).toEqual([r1.id, r2.id]);
		expect(topRow?.replies?.truncated).toBe(false);
		expect(page.data.find((x) => x.id === r1.id)?.replies).toBeUndefined();
		const plain = await list("");
		expect(plain.data.every((x) => x.replies === undefined && x.video === undefined)).toBe(true);
		const bad = await call("/api/comments?expand=everything");
		expect(bad.status).toBe(400);
		expect(await errorCode(bad)).toBe("invalid_expand");
	});
});

describe("GET /comments/:commentId", () => {
	it("returns one comment with an ETag, its thread and its video", async () => {
		const w = await world();
		const top = await post({ videoId: w.video, text: "top" });
		const reply = await post({ videoId: w.video, text: "reply", parentId: top.id });
		const nested = await post({ videoId: w.video, text: "nested", parentId: reply.id });
		const res = await call(`/api/comments/${top.id}?expand=replies,video`);
		expect(res.status).toBe(200);
		expect(res.headers.get("etag")).toBe(`"${top.etag}"`);
		const { comment } = (await res.json()) as { comment: CommentExpanded };
		expect(comment.replies?.data.map((r) => r.id).sort()).toEqual([reply.id, nested.id].sort());
		expect(comment.replies?.truncated).toBe(false);
		expect(comment.video).toMatchObject({ id: w.video, title: "Cut v1" });
		const replyView = await json<{ comment: CommentExpanded }>(`/api/comments/${reply.id}?expand=replies`);
		expect(replyView.comment.replies?.data.map((r) => r.id)).toEqual([nested.id]);
		const bare = await json<{ comment: CommentExpanded }>(`/api/comments/${top.id}`);
		expect(bare.comment.replies).toBeUndefined();
		expect((await call("/api/comments/missing")).status).toBe(404);
	});
});

describe("PATCH /comments/:commentId", () => {
	it("lets only the author edit text, range and drawing; members and admins resolve", async () => {
		const w = await world();
		const note = await post({ videoId: w.video, text: "typo" }, VIEWER);
		for (const [as, body] of [
			[MEMBER, { text: "x" }],
			[ADMIN, { text: "x" }],
			[ADMIN, { range: { start: 1, end: 2 } }],
			[ADMIN, { annotation: ARROW }],
		] as const) {
			const res = await patch(note.id, body, as);
			expect(res.status).toBe(403);
			expect(await errorCode(res)).toBe("forbidden");
		}
		const edited = await json<{ comment: Comment }>(`/api/comments/${note.id}`, {
			as: VIEWER,
			method: "PATCH",
			body: { text: "fixed", range: { start: 1, end: 2 }, annotation: ARROW },
		});
		expect(edited.comment).toMatchObject({ text: "fixed", range: { start: 1, end: 2 }, annotation: ARROW });
		const cleared = await json<{ comment: Comment }>(`/api/comments/${note.id}`, {
			as: VIEWER,
			method: "PATCH",
			body: { range: null, annotation: null },
		});
		expect(cleared.comment).toMatchObject({ range: null, annotation: null, text: "fixed" });

		const viewerResolve = await patch(note.id, { resolved: true }, VIEWER);
		expect(viewerResolve.status).toBe(403);
		const resolved = await json<{ comment: Comment }>(`/api/comments/${note.id}`, {
			as: MEMBER,
			method: "PATCH",
			body: { resolved: true },
		});
		expect(resolved.comment.resolved).toBe(true);
	});

	it("sets editedAt only when the text really changes, and writes nothing for no change", async () => {
		const w = await world();
		const note = await post({ videoId: w.video, text: "first" }, MEMBER);
		const send = (body: Record<string, unknown>) =>
			json<{ comment: Comment }>(`/api/comments/${note.id}`, { as: MEMBER, method: "PATCH", body }).then(
				(r) => r.comment,
			);
		expect(await send({ resolved: true })).toMatchObject({ resolved: true, editedAt: null });
		expect(await send({ text: "first", resolved: false })).toMatchObject({ resolved: false, editedAt: null });
		const edited = await send({ text: "second" });
		expect(edited.editedAt).toEqual(expect.any(Number));
		const resolved = await send({ resolved: true });
		expect(resolved.editedAt).toBe(edited.editedAt);
		await getDb(env).update(comments).set({ updatedAt: 42 }).where(eq(comments.id, note.id));
		const unchanged = await send({ text: "second", resolved: true });
		expect(unchanged.updatedAt).toBe(42);
	});

	it("honours If-Match: 412 when stale, success with the current etag", async () => {
		const w = await world();
		const note = await post({ videoId: w.video, text: "v1" });
		const stale = await patch(note.id, { text: "v2" }, ADMIN, { "if-match": '"12345"' });
		expect(stale.status).toBe(412);
		const body = (await stale.json()) as { error: { code: string; details: { etag: string } } };
		expect(body.error).toMatchObject({ code: "precondition_failed", details: { etag: note.etag } });
		const fresh = await patch(note.id, { text: "v2" }, ADMIN, { "if-match": `"${note.etag}"` });
		expect(fresh.status).toBe(200);
		expect(fresh.headers.get("etag")).toMatch(/^"\d+"$/);
	});

	it("emits comment.updated with previous, and comment.resolved / comment.reopened", async () => {
		const w = await world();
		const note = await post({ videoId: w.video, text: "before" });
		await getDb(env).delete(events);
		expect((await patch(note.id, { text: "after", resolved: true })).status).toBe(200);
		expect((await patch(note.id, { resolved: false })).status).toBe(200);
		expect((await patch(note.id, { resolved: false })).status).toBe(200); // no change, no event
		const rows = await getDb(env).select().from(events).orderBy(events.id);
		expect(rows.map((r) => r.type)).toEqual(["comment.updated", "comment.resolved", "comment.reopened"]);
		const data = rows[0]?.data as { comment: Comment; previous: Comment };
		expect(data.comment.text).toBe("after");
		expect(data.previous.text).toBe("before");
	});
});

describe("DELETE /comments/:commentId", () => {
	it("deletes replies at any depth; authors and admins only; dryRun changes nothing", async () => {
		const w = await world();
		const parent = await post({ videoId: w.video, text: "parent" }, MEMBER);
		const reply = await post({ videoId: w.video, text: "reply", parentId: parent.id }, VIEWER);
		const nested = await post({ videoId: w.video, text: "nested", parentId: reply.id }, MEMBER);
		const other = await post({ videoId: w.video, text: "other" }, VIEWER);

		const notYours = await call(`/api/comments/${other.id}`, { as: MEMBER, method: "DELETE" });
		expect(notYours.status).toBe(403);

		const dry = await json<DeleteResult>(`/api/comments/${parent.id}?dryRun=true`, {
			as: MEMBER,
			method: "DELETE",
		});
		expect(dry).toMatchObject({ id: parent.id, dryRun: true, deleted: false, removes: { comments: 3 } });
		expect(dry.commentIds.sort()).toEqual([parent.id, reply.id, nested.id].sort());
		expect((await list("")).data).toHaveLength(4);

		await getDb(env).delete(events);
		const done = await json<DeleteResult>(`/api/comments/${parent.id}`, { as: MEMBER, method: "DELETE" });
		expect(done).toMatchObject({
			dryRun: false,
			deleted: true,
			removes: { comments: 3, videos: 0, folders: 0 },
		});
		expect((await list("")).data.map((c) => c.id)).toEqual([other.id]);
		const [event] = await getDb(env).select().from(events);
		expect(event).toMatchObject({ type: "comment.deleted", commentId: parent.id });
		expect((event?.data as { commentIds: string[] }).commentIds.sort()).toEqual(dry.commentIds);
		expect((await call(`/api/comments/${parent.id}`, { method: "DELETE" })).status).toBe(404);

		// Admins can delete anyone's.
		const byAdmin = await json<DeleteResult>(`/api/comments/${other.id}`, { method: "DELETE" });
		expect(byAdmin.deleted).toBe(true);
	});
});

describe("API keys", () => {
	it("decides the scope by body field: resolving needs comments:resolve", async () => {
		const w = await world();
		const { secret } = await createKey({ scopes: ["comments:read", "comments:write"] });
		const { comment } = await json<{ comment: Comment }>(
			"/api/comments",
			keyOptions(secret, { method: "POST", body: { videoId: w.video, text: "agent" } }),
			201,
		);
		const path = `/api/comments/${comment.id}`;
		const resolve = await call(path, keyOptions(secret, { method: "PATCH", body: { resolved: true } }));
		expect(resolve.status).toBe(403);
		expect(await errorCode(resolve)).toBe("insufficient_scope");
		const edit = await call(path, keyOptions(secret, { method: "PATCH", body: { text: "edited" } }));
		expect(edit.status).toBe(200);
		const del = await call(path, keyOptions(secret, { method: "DELETE" }));
		expect(del.status).toBe(403);
		expect(await errorCode(del)).toBe("insufficient_scope");

		const resolver = await createKey({ scopes: ["comments:read", "comments:resolve"] });
		const resolved = await call(
			path,
			keyOptions(resolver.secret, { method: "PATCH", body: { resolved: true } }),
		);
		expect(resolved.status).toBe(200);
	});

	it("keeps a folder-limited key inside its folders, whatever the filters say", async () => {
		const w = await world();
		const inside = await seedVideo(w.sub);
		const outside = await seedVideo(w.other);
		const inStack = await seedVideo(w.other, { stackId: outside, versionNumber: 2 });
		const a = await post({ videoId: w.video, text: "inside top" });
		const b = await post({ videoId: inside, text: "inside sub" });
		const x = await post({ videoId: outside, text: "outside" });
		const y = await post({ videoId: inStack, text: "outside v2" });
		const { secret } = await createKey({ constraints: { folderIds: [w.folder] } });
		const ids = async (query: string) =>
			(await json<List>(`/api/comments${query}`, keyOptions(secret))).data.map((c) => c.id).sort();

		expect(await ids("")).toEqual([a.id, b.id].sort());
		for (const query of [
			`?video=${outside}`,
			`?stack=${outside}`,
			`?folder=${w.other}`,
			`?ancestor=${w.other}`,
			"?q=outside",
		]) {
			expect(await ids(query), query).toEqual([]);
		}
		expect(await ids(`?ancestor=${w.folder}`)).toEqual([a.id, b.id].sort());

		expect((await call(`/api/comments/${x.id}`, keyOptions(secret))).status).toBe(404);
		for (const body of [
			{ videoId: outside, text: "nope" },
			{ videoId: "missing", text: "nope" },
			{ videoId: w.video, parentId: y.id, text: "nope" },
		]) {
			const res = await call("/api/comments", keyOptions(secret, { method: "POST", body }));
			expect(res.status).toBe(403);
			expect(await errorCode(res)).toBe("outside_key_constraints");
		}
		const patchOutside = await call(
			`/api/comments/${x.id}`,
			keyOptions(secret, { method: "PATCH", body: { resolved: true } }),
		);
		expect(patchOutside.status).toBe(404);
	});
});
