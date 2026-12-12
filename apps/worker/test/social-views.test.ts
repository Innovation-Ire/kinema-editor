// Seen-by and reactions through the API: heartbeats merge and throttle, the
// views list and its member filters, reactions with counts and mine, their
// events, and key constraints.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Scope } from "#shared/api.ts";
import type { CommentReactions, VideoView } from "#shared/operations/social.ts";
import { getDb } from "../db/client.ts";
import { commentReactions, videoViews } from "../db/schema/social.ts";
import { auditLog, comments, events, users } from "../db/schema.ts";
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

async function createKey(email: string, scopes: Scope[], folderIds: string[] | null = null): Promise<string> {
	return (await seedApiKey(email, { scopes, folderIds, name: "test key" })).token;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function seedComment(videoId: string, authorEmail: string, text = "Note"): Promise<string> {
	const id = `c_${crypto.randomUUID()}`;
	const now = Date.now();
	await db.insert(comments).values({
		id,
		videoId,
		parentId: null,
		authorId: await userId(authorEmail),
		text,
		timestampSeconds: 1,
		resolved: false,
		createdAt: now,
		updatedAt: now,
	});
	return id;
}

describe("views (seen-by)", () => {
	let folder: string;
	let video: string;

	beforeEach(async () => {
		await resetTables();
		await db.delete(videoViews);
		const { team } = await setup();
		await db.update(users).set({ name: "Ada Lovelace" }).where(eq(users.email, MEMBER));
		folder = await seedFolder(team.id, "Launch");
		video = await seedVideo(folder, { durationSeconds: 100 });
	});

	const beat = (body: unknown, as = MEMBER) =>
		json<{ view: VideoView; recorded: boolean }>(`/api/videos/${video}/views`, { method: "POST", as, body });

	it("merges heartbeats into ranges, percent and last position", async () => {
		const first = await beat({ positionSeconds: 10, watchedRanges: [{ start: 0, end: 10 }] });
		expect(first.recorded).toBe(true);
		expect(first.view).toMatchObject({ watchedSeconds: 10, percentWatched: 0.1, lastPositionSeconds: 10 });
		const second = await beat({ positionSeconds: 50, watchedRanges: [{ start: 40, end: 50 }] });
		expect(second.view.watchedRanges).toEqual([
			{ start: 0, end: 10 },
			{ start: 40, end: 50 },
		]);
		expect(second.view.percentWatched).toBeCloseTo(0.2);
		expect(second.view.firstSeenAt).toBe(first.view.firstSeenAt);
	});

	it("throttles heartbeats that add nothing", async () => {
		await beat({ positionSeconds: 10, watchedRanges: [{ start: 0, end: 10 }] });
		const again = await beat({ positionSeconds: 10.2 });
		expect(again.recorded).toBe(false);
		expect(again.view.lastPositionSeconds).toBe(10);
	});

	it("lets an agent mark a video completed, and doesn't audit heartbeats", async () => {
		const token = await createKey(MEMBER, ["videos:read", "views:write"]);
		const res = await json<{ view: VideoView }>(`/api/videos/${video}/views`, {
			method: "POST",
			headers: bearer(token),
			body: { positionSeconds: 100, completed: true },
		});
		expect(res.view.completed).toBe(true);
		expect(await db.select().from(auditLog)).toEqual([]);
	});

	it("needs views:write", async () => {
		const token = await createKey(MEMBER, ["videos:read"]);
		const res = await call(`/api/videos/${video}/views`, {
			method: "POST",
			headers: bearer(token),
			body: { positionSeconds: 1 },
		});
		expect(res.status).toBe(403);
	});

	it("lets viewers record views", async () => {
		expect((await beat({ positionSeconds: 3 }, VIEWER)).recorded).toBe(true);
	});

	it("lists viewers, everyone, the unseen and the unfinished", async () => {
		await beat({ positionSeconds: 10, watchedRanges: [{ start: 0, end: 10 }] }, MEMBER);
		await beat({ positionSeconds: 100, completed: true }, ADMIN);
		const list = (members?: string) =>
			json<{ data: VideoView[] }>(`/api/videos/${video}/views${members ? `?members=${members}` : ""}`);
		const viewers = await list();
		expect(viewers.data.map((v) => v.user.email).sort()).toEqual([ADMIN, MEMBER].sort());
		expect((await list("unseen")).data.map((v) => v.user.email)).toEqual([VIEWER]);
		expect((await list("unseen")).data[0]).toMatchObject({
			lastSeenAt: null,
			watchedSeconds: 0,
			completed: false,
		});
		expect((await list("unfinished")).data.map((v) => v.user.email)).toEqual([MEMBER, VIEWER]);
		expect((await list("all")).data).toHaveLength(3);
	});

	it("hides views of videos outside a key's folders", async () => {
		const other = await seedFolder((await db.query.teams.findFirst())?.id ?? "", "Other");
		const token = await createKey(MEMBER, ["videos:read", "views:write"], [other]);
		expect((await call(`/api/videos/${video}/views`, { headers: bearer(token) })).status).toBe(404);
		const write = await call(`/api/videos/${video}/views`, {
			method: "POST",
			headers: bearer(token),
			body: { positionSeconds: 1 },
		});
		expect(write.status).toBe(404);
	});
});

describe("reactions", () => {
	let folder: string;
	let video: string;
	let comment: string;

	beforeEach(async () => {
		await resetTables();
		await db.delete(commentReactions);
		const { team } = await setup();
		folder = await seedFolder(team.id, "Launch");
		video = await seedVideo(folder);
		comment = await seedComment(video, ADMIN);
	});

	const react = (emoji: string, as = MEMBER, method = "POST") =>
		json<CommentReactions>(`/api/comments/${comment}/reactions/${encodeURIComponent(emoji)}`, { method, as });

	it("aggregates counts and mine, and is idempotent", async () => {
		await react("thumbsup", MEMBER);
		await react("👍", ADMIN);
		const again = await react("thumbsup", MEMBER);
		expect(again.reactions).toEqual([expect.objectContaining({ emoji: "👍", count: 2, mine: true })]);
		expect(again.reactions[0]?.users.map((u) => u.email)).toEqual([MEMBER, ADMIN]);
		const asViewer = await json<{ data: CommentReactions[] }>(`/api/videos/${video}/reactions`, {
			as: VIEWER,
		});
		expect(asViewer.data).toEqual([
			{ commentId: comment, reactions: [expect.objectContaining({ count: 2, mine: false })] },
		]);
		const added = await db.select().from(events).where(eq(events.type, "comment.reaction.added"));
		expect(added).toHaveLength(2);
		expect(added[0]?.data).toMatchObject({ commentId: comment, emoji: "👍", count: 1 });
	});

	it("removes only your own reaction, and emits only on a change", async () => {
		await react("eyes", MEMBER);
		await react("eyes", ADMIN);
		const after = await react("eyes", MEMBER, "DELETE");
		expect(after.reactions).toEqual([expect.objectContaining({ emoji: "👀", count: 1, mine: false })]);
		await react("eyes", MEMBER, "DELETE");
		expect(await db.select().from(events).where(eq(events.type, "comment.reaction.removed"))).toHaveLength(1);
	});

	it("rejects text that isn't an emoji", async () => {
		const res = await call(`/api/comments/${comment}/reactions/hello`, { method: "POST", as: MEMBER });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_emoji");
	});

	it("404s for a comment outside the key's folders", async () => {
		const team = await db.query.teams.findFirst();
		const other = await seedFolder(team?.id ?? "", "Other");
		const token = await createKey(MEMBER, ["comments:read", "comments:write"], [other]);
		const res = await call(`/api/comments/${comment}/reactions/fire`, {
			method: "POST",
			headers: bearer(token),
		});
		expect(res.status).toBe(404);
		expect((await call(`/api/videos/${video}/reactions`, { headers: bearer(token) })).status).toBe(404);
	});
});
