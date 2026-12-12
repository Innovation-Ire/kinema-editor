// Mentions and the notifications inbox through the API: who gets notified
// for what, never the actor (or the actor's own keys), settings, read state,
// the notification.created event, and key folder constraints.
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { EventListResponse, EventType, Scope } from "#shared/api.ts";
import type { Comment } from "#shared/contract.ts";
import type { NotificationList, NotificationSettings } from "#shared/operations/social.ts";
import { hydrateVideo } from "../api/mappers.ts";
import { getDb } from "../db/client.ts";
import { commentMentions, notificationSettings, notifications } from "../db/schema/social.ts";
import { users, videos } from "../db/schema.ts";
import { emitEventFromEnv } from "../events/emit.ts";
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
	return (await seedApiKey(email, { scopes, folderIds, name: "Review agent" })).token;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function post(body: Record<string, unknown>, as = MEMBER, headers: Record<string, string> = {}) {
	const res = await json<{ comment: Comment }>("/api/comments", { method: "POST", as, headers, body }, 201);
	return res.comment;
}

const inbox = (as: string, query = "") => json<NotificationList>(`/api/notifications${query}`, { as });

describe("notifications", () => {
	let teamId: string;
	let folder: string;
	let video: string;
	let adminId: string;
	let memberId: string;

	beforeEach(async () => {
		await resetTables();
		await db.batch([db.delete(notifications), db.delete(commentMentions), db.delete(notificationSettings)]);
		const { team, admin, member } = await setup();
		teamId = team.id;
		adminId = admin.id;
		memberId = member.id;
		await db.update(users).set({ name: "Grace Hopper" }).where(eq(users.email, ADMIN));
		await db.update(users).set({ name: "Ada Lovelace" }).where(eq(users.email, MEMBER));
		await db.update(users).set({ name: "Sam Viewer" }).where(eq(users.email, VIEWER));
		folder = await seedFolder(team.id, "Launch");
		// Grace (the admin) uploaded the video.
		video = await seedVideo(folder, { title: "Launch film", uploadedBy: adminId });
	});

	it("resolves mentions on the comment and notifies the mentioned member", async () => {
		const comment = await post({
			videoId: video,
			timestampSeconds: 75.4,
			text: "@viewer can you check? cc @Grace Hopper",
		});
		expect(comment.mentions.map((u) => u.email)).toEqual([VIEWER, ADMIN]);
		// Stored after the event, and shown from storage on reads.
		expect(
			await db.select().from(commentMentions).where(eq(commentMentions.commentId, comment.id)),
		).toHaveLength(2);
		const read = await json<{ comment: Comment }>(`/api/comments/${comment.id}`);
		expect(read.comment.mentions.map((u) => u.email)).toEqual([VIEWER, ADMIN]);

		const sam = await inbox(VIEWER);
		expect(sam.unreadCount).toBe(1);
		expect(sam.data[0]).toMatchObject({
			type: "mention",
			title: "Ada Lovelace mentioned you on Launch film v1",
			body: "1:15 · @viewer can you check? cc @Grace Hopper",
			commentId: comment.id,
			videoId: video,
			timestampSeconds: 75.4,
			actor: { user: { email: MEMBER }, keyId: null },
			desktop: true,
			links: { app: `kinema://video/${video}?t=75.4&comment=${comment.id}` },
		});
		// Grace is both mentioned and the uploader: one notification, the mention.
		const grace = await inbox(ADMIN);
		expect(grace.data.map((n) => n.type)).toEqual(["mention"]);
		// Ada wrote it: nothing for her.
		expect((await inbox(MEMBER)).data).toEqual([]);
	});

	it("notifies the uploader of top-level comments and the parent's author of replies", async () => {
		const top = await post({ videoId: video, text: "Logo is small" }, MEMBER);
		expect((await inbox(ADMIN)).data.map((n) => [n.type, n.commentId])).toEqual([
			["comment_on_upload", top.id],
		]);
		const reply = await post({ videoId: video, parentId: top.id, text: "Agreed" }, VIEWER);
		expect((await inbox(MEMBER)).data.map((n) => [n.type, n.commentId])).toEqual([["reply", reply.id]]);
		// Replies don't notify the uploader.
		expect((await inbox(ADMIN)).data).toHaveLength(1);
	});

	it("never notifies the actor, including through their own API key", async () => {
		await post({ videoId: video, text: "@tester note to self" }, ADMIN);
		const token = await createKey(ADMIN, ["comments:read", "comments:write"]);
		await post({ videoId: video, text: "@Grace Hopper from my agent" }, ADMIN, bearer(token));
		expect((await inbox(ADMIN)).data).toEqual([]);
	});

	it("names the agent when another user's key acts", async () => {
		const token = await createKey(MEMBER, ["comments:read", "comments:write"]);
		await post({ videoId: video, text: "Checked loudness" }, MEMBER, bearer(token));
		const [n] = (await inbox(ADMIN)).data;
		expect(n?.title).toBe("Ada Lovelace via Review agent commented on Launch film v1");
		expect(n?.actor?.keyName).toBe("Review agent");
	});

	it("notifies members an edit newly mentions, once", async () => {
		const comment = await post({ videoId: video, text: "Logo" }, VIEWER);
		const edit = (text: string) =>
			json(`/api/comments/${comment.id}`, { method: "PATCH", as: VIEWER, body: { text } });
		await edit("Logo, @member?");
		const edited = await json<{ comment: Comment }>(`/api/comments/${comment.id}`);
		expect(edited.comment.mentions.map((u) => u.email)).toEqual([MEMBER]);
		await edit("Logo");
		await edit("Logo, @Ada Lovelace!");
		expect((await inbox(MEMBER)).data.map((n) => n.type)).toEqual(["mention"]);
	});

	it("notifies the author when their comment is resolved", async () => {
		const comment = await post({ videoId: video, text: "Fix it" }, MEMBER);
		await json(`/api/comments/${comment.id}`, { method: "PATCH", as: ADMIN, body: { resolved: true } });
		const n = await inbox(MEMBER);
		expect(n.data[0]).toMatchObject({ type: "comment_resolved", desktop: false });
	});

	it("notifies commenters of a stack when a new version is ready, not its uploader", async () => {
		await post({ videoId: video, text: "v1 note" }, MEMBER);
		const v2 = await seedVideo(folder, {
			title: "Launch film",
			stackId: video,
			versionNumber: 2,
			uploadedBy: adminId,
		});
		const row = await db.select().from(videos).where(eq(videos.id, v2)).get();
		if (!row) throw new Error("no v2");
		await emitEventFromEnv(env, db, {
			type: "video.ready",
			teamId,
			folderId: folder,
			videoId: v2,
			actor: null,
			data: { video: await hydrateVideo(db, row) },
		});
		const n = await inbox(MEMBER);
		expect(n.data[0]).toMatchObject({
			type: "new_version",
			title: "Grace Hopper uploaded Launch film v2",
			videoId: v2,
			actor: { user: { id: adminId } },
		});
		expect((await inbox(ADMIN)).data.map((x) => x.type)).toEqual(["comment_on_upload"]);
	});

	it("notifies the uploader when QC fails", async () => {
		const emitQc = (summary: string) =>
			emitEventFromEnv(env, db, {
				type: "video.qc.completed" as EventType,
				teamId,
				folderId: folder,
				videoId: video,
				actor: null,
				data: {
					report: {
						summary,
						checks: [{ label: "Loudness", status: summary, summary: "-9 LUFS (target -14)" }],
					},
				},
			});
		await emitQc("pass");
		await emitQc("fail");
		const n = await inbox(ADMIN);
		expect(n.data).toHaveLength(1);
		expect(n.data[0]).toMatchObject({
			type: "qc_failed",
			title: "QC failed on Launch film v1",
			body: "Loudness: -9 LUFS (target -14)",
			actor: null,
		});
	});

	it("follows the recipient's settings", async () => {
		const defaults = await json<{ settings: NotificationSettings }>("/api/me/notification-settings", {
			as: MEMBER,
		});
		expect(defaults.settings).toMatchObject({ desktop: true, updatedAt: null });
		const changed = await json<{ settings: NotificationSettings }>("/api/me/notification-settings", {
			method: "PATCH",
			as: ADMIN,
			body: { types: { comment_on_upload: { desktop: false }, mention: { inbox: false } } },
		});
		expect(changed.settings.types.comment_on_upload).toEqual({ inbox: true, desktop: false });
		expect(changed.settings.types.mention).toEqual({ inbox: false, desktop: true });
		await post({ videoId: video, text: "@Grace Hopper look" }, MEMBER);
		await post({ videoId: video, text: "and this" }, MEMBER);
		const n = await inbox(ADMIN);
		expect(n.data.map((x) => [x.type, x.desktop])).toEqual([["comment_on_upload", false]]);
	});

	it("marks read by id and all, and filters unread and type", async () => {
		const a = await post({ videoId: video, text: "one" }, MEMBER);
		await post({ videoId: video, text: "two" }, MEMBER);
		await post({ videoId: video, parentId: a.id, text: "@Ada Lovelace three" }, ADMIN);
		const all = await inbox(ADMIN);
		expect(all.unreadCount).toBe(2);
		const first = all.data[1];
		if (!first) throw new Error("no notification");
		const marked = await json<{ updated: number; unreadCount: number }>("/api/notifications/read", {
			method: "POST",
			as: ADMIN,
			body: { ids: [first.id, "n_missing"] },
		});
		expect(marked).toEqual({ updated: 1, unreadCount: 1 });
		expect((await inbox(ADMIN, "?unread=true")).data).toHaveLength(1);
		expect((await inbox(ADMIN, "?unread=false")).data.map((n) => n.id)).toEqual([first.id]);
		// Someone else's id changes nothing.
		const other = await json<{ updated: number }>("/api/notifications/read", {
			method: "POST",
			as: MEMBER,
			body: { ids: [first.id], read: false },
		});
		expect(other.updated).toBe(0);
		expect((await inbox(MEMBER, "?type=mention")).data).toHaveLength(1);
		expect((await inbox(MEMBER, "?type=reply")).data).toHaveLength(0);
		const rest = await json<{ updated: number; unreadCount: number }>("/api/notifications/read", {
			method: "POST",
			as: ADMIN,
			body: { all: true },
		});
		expect(rest).toEqual({ updated: 1, unreadCount: 0 });
		expect((await call("/api/notifications?type=nope", { as: ADMIN })).status).toBe(400);
	});

	it("records notification.created for the recipient only, with everything to render it", async () => {
		await post({ videoId: video, text: "@Sam Viewer please review" }, MEMBER);
		const sam = await json<EventListResponse>("/api/events?types=notification.created", { as: VIEWER });
		expect(sam.data).toHaveLength(1);
		expect(sam.data[0]?.data).toMatchObject({
			recipientId: await userId(VIEWER),
			notification: {
				type: "mention",
				title: "Ada Lovelace mentioned you on Launch film v1",
				desktop: true,
				links: { app: expect.stringMatching(/^kinema:\/\/video\//), web: expect.stringContaining("/v/") },
				actor: { user: { email: MEMBER } },
			},
		});
		expect(sam.data[0]?.actor?.user.id).toBe(memberId);
		// Grace (an admin, and the uploader) gets her own, not Sam's.
		const grace = await json<EventListResponse>("/api/events?types=notification.created", { as: ADMIN });
		expect(grace.data.map((e) => e.data.recipientId)).toEqual([adminId]);
	});

	it("hides notifications about videos outside a key's folders", async () => {
		const other = await seedFolder(teamId, "Secret");
		const hidden = await seedVideo(other, { title: "Secret cut", uploadedBy: adminId });
		await post({ videoId: video, text: "visible" }, MEMBER);
		await post({ videoId: hidden, text: "hidden" }, MEMBER);
		expect((await inbox(ADMIN)).data).toHaveLength(2);

		const token = await createKey(
			ADMIN,
			["notifications:read", "notifications:write", "events:read"],
			[folder],
		);
		const limited = await json<NotificationList>("/api/notifications", { headers: bearer(token) });
		expect(limited.data.map((n) => n.videoId)).toEqual([video]);
		expect(limited.unreadCount).toBe(1);
		const marked = await json<{ updated: number }>("/api/notifications/read", {
			method: "POST",
			headers: bearer(token),
			body: { all: true },
		});
		expect(marked.updated).toBe(1);
		expect((await inbox(ADMIN)).unreadCount).toBe(1);
		const stream = await json<EventListResponse>("/api/events?types=notification.created", {
			headers: bearer(token),
		});
		expect(stream.data.map((e) => e.videoId)).toEqual([video]);
	});

	it("drops notifications with the comment or video they point at", async () => {
		const comment = await post({ videoId: video, text: "@Grace Hopper gone soon" }, MEMBER);
		expect((await inbox(ADMIN)).data).toHaveLength(1);
		await json(`/api/comments/${comment.id}`, { method: "DELETE", as: MEMBER });
		expect((await inbox(ADMIN)).data).toEqual([]);
		expect(await db.select().from(commentMentions)).toEqual([]);
	});
});
