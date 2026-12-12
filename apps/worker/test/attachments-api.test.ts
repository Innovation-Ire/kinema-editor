// Comment attachments through the full app, against FakeCloud's R2: start,
// PUT (one request or multipart parts), complete, post the comment with
// attachmentIds or attach to an existing one, list and get with signed URLs,
// delete, cleanup when comments and videos go, the hourly sweep, and
// folder-limited keys that must never see attachments outside their folders.

import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Comment, CommentExpanded, ListResponse } from "#shared/contract.ts";
import {
	ATTACHMENT_PART_SIZE_BYTES,
	ATTACHMENT_PENDING_TTL_MS,
	type Attachment,
	type AttachmentUpload,
} from "#shared/operations/attachments.ts";
import { sweepAttachments } from "../api/attachment-store.ts";
import { purgeExpiredTrash } from "../api/trash.ts";
import { getDb } from "../db/client.ts";
import { commentAttachments } from "../db/schema/attachments.ts";
import { events } from "../db/schema.ts";
import { ADMIN, MEMBER, resetTables, seedFolder, seedVideo, setup } from "./api-helpers.ts";
import { CLOUD_VARS, FakeCloud, makeEnv, mediaApi, seedKey, withKey } from "./media-fixtures.ts";

const api = mediaApi();
const db = () => getDb(env);

afterEach(() => {
	vi.unstubAllGlobals();
});

beforeEach(async () => {
	await resetTables();
	await db().delete(commentAttachments);
});

async function world() {
	const cloud = new FakeCloud();
	cloud.install();
	const { team } = await setup();
	const folderId = await seedFolder(team.id, "Shoot");
	const videoId = await seedVideo(folderId, { status: "ready" });
	return { cloud, team, folderId, videoId };
}

type Started = { attachment: Attachment; upload: AttachmentUpload };

const PNG = { filename: "ref.png", contentType: "image/png", sizeBytes: 1234, width: 640, height: 360 };

async function start(videoId: string, body: Record<string, unknown> = PNG, as = MEMBER): Promise<Started> {
	return await api.json<Started>(`/api/videos/${videoId}/attachments`, { method: "POST", as, body }, 201);
}

async function putWhole(url: string, size: number): Promise<void> {
	const res = await fetch(url, { method: "PUT", headers: { "x-test-size": String(size) } });
	expect(res.ok).toBe(true);
}

async function uploaded(videoId: string, as = MEMBER, body = PNG): Promise<Attachment> {
	const { attachment, upload } = await start(videoId, body, as);
	if (!upload.url) throw new Error("expected a put upload");
	await putWhole(upload.url, body.sizeBytes);
	return (
		await api.json<{ attachment: Attachment }>(`/api/attachments/${attachment.id}/complete`, {
			method: "POST",
			as,
			body: {},
		})
	).attachment;
}

async function comment(videoId: string, attachmentIds: string[], as = MEMBER): Promise<Comment> {
	return (
		await api.json<{ comment: Comment }>(
			"/api/comments",
			{
				method: "POST",
				as,
				body: { videoId, text: "See the reference", timestampSeconds: 1, attachmentIds },
			},
			201,
		)
	).comment;
}

async function eventTypes(): Promise<string[]> {
	return (await db().select({ type: events.type }).from(events)).map((e) => e.type);
}

describe("upload and attach", () => {
	it("uploads with one PUT, posts it on a comment and lists it with signed URLs", async () => {
		const { cloud, videoId } = await world();
		const { attachment, upload } = await start(videoId);
		expect(attachment).toMatchObject({ status: "uploading", commentId: null, kind: "image", url: null });
		expect(upload.method).toBe("put");
		expect(upload.url).toContain(`/attachments/${videoId}/${attachment.id}/ref.png`);
		expect(upload.parts).toEqual([]);

		// Completing before the bytes arrive is refused.
		const early = await api.call(`/api/attachments/${attachment.id}/complete`, {
			method: "POST",
			as: MEMBER,
			body: {},
		});
		expect(early.status).toBe(400);
		expect(((await early.json()) as { error: { code: string } }).error.code).toBe("incomplete_upload");

		await putWhole(upload.url ?? "", PNG.sizeBytes);
		const done = await api.json<{ attachment: Attachment }>(`/api/attachments/${attachment.id}/complete`, {
			method: "POST",
			as: MEMBER,
			body: {},
		});
		expect(done.attachment.status).toBe("ready");
		expect(done.attachment.url).toContain("response-content-type=image%2Fpng");
		expect(done.attachment.downloadUrl).toContain("response-content-disposition");

		const posted = await comment(videoId, [attachment.id]);
		expect(posted.attachments).toEqual([
			{
				id: attachment.id,
				kind: "image",
				filename: "ref.png",
				contentType: "image/png",
				sizeBytes: 1234,
				width: 640,
				height: 360,
				durationSeconds: null,
			},
		]);
		// Comment reads carry the metadata.
		const read = await api.json<{ comment: CommentExpanded }>(`/api/comments/${posted.id}`, { as: MEMBER });
		expect(read.comment.attachments.map((a) => a.id)).toEqual([attachment.id]);
		const listed = await api.json<ListResponse<CommentExpanded>>(`/api/comments?video=${videoId}`, {
			as: MEMBER,
		});
		expect(listed.data[0]?.attachments).toHaveLength(1);

		const files = await api.json<ListResponse<Attachment>>(`/api/videos/${videoId}/attachments`, {
			as: MEMBER,
		});
		expect(files.data).toHaveLength(1);
		expect(files.data[0]).toMatchObject({ id: attachment.id, commentId: posted.id, status: "ready" });
		expect(files.data[0]?.url).toContain("X-Amz-Signature");
		const one = await api.json<{ attachment: Attachment }>(`/api/attachments/${attachment.id}`, {
			as: ADMIN,
		});
		expect(one.attachment.commentId).toBe(posted.id);
		expect(cloud.objects.has(`attachments/${videoId}/${attachment.id}/ref.png`)).toBe(true);
	});

	it("uploads a large clip as multipart parts", async () => {
		const { cloud, videoId } = await world();
		const sizeBytes = ATTACHMENT_PART_SIZE_BYTES + 10;
		const { attachment, upload } = await start(videoId, {
			filename: "ref.mov",
			contentType: "video/quicktime",
			sizeBytes,
		});
		expect(upload.method).toBe("multipart");
		expect(upload.parts.map((p) => p.partNumber)).toEqual([1, 2]);
		const etags = [
			await cloud.putPart(upload.parts[0]?.url ?? "", ATTACHMENT_PART_SIZE_BYTES),
			await cloud.putPart(upload.parts[1]?.url ?? "", 10),
		];
		const missing = await api.call(`/api/attachments/${attachment.id}/complete`, {
			method: "POST",
			as: MEMBER,
			body: { parts: [{ partNumber: 1, etag: etags[0] }] },
		});
		expect(missing.status).toBe(400);
		const done = await api.json<{ attachment: Attachment }>(`/api/attachments/${attachment.id}/complete`, {
			method: "POST",
			as: MEMBER,
			body: { parts: etags.map((etag, i) => ({ partNumber: i + 1, etag })) },
		});
		expect(done.attachment).toMatchObject({ status: "ready", kind: "video" });
	});

	it("refuses other types, oversize files and a size mismatch", async () => {
		const { videoId } = await world();
		const bad = await api.call(`/api/videos/${videoId}/attachments`, {
			method: "POST",
			as: MEMBER,
			body: { filename: "x.docx", contentType: "application/msword", sizeBytes: 10 },
		});
		expect(bad.status).toBe(400);
		expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_attachment");
		const big = await api.call(`/api/videos/${videoId}/attachments`, {
			method: "POST",
			as: MEMBER,
			body: { filename: "x.png", contentType: "image/png", sizeBytes: 51 * 1024 ** 2 },
		});
		expect(big.status).toBe(400);

		const { attachment, upload } = await start(videoId);
		await putWhole(upload.url ?? "", 10);
		const short = await api.call(`/api/attachments/${attachment.id}/complete`, {
			method: "POST",
			as: MEMBER,
			body: {},
		});
		expect(short.status).toBe(400);
	});

	it("only links your own ready, unattached files on the same video", async () => {
		const { folderId, videoId } = await world();
		const other = await seedVideo(folderId, { status: "ready" });
		const mine = await uploaded(videoId);
		const admins = await uploaded(videoId, ADMIN);
		const elsewhere = await uploaded(other);
		const { attachment: pending } = await start(videoId);
		for (const id of [admins.id, elsewhere.id, pending.id, "missing"]) {
			const res = await api.call("/api/comments", {
				method: "POST",
				as: MEMBER,
				body: { videoId, text: "x", attachmentIds: [id] },
			});
			expect(res.status).toBe(400);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_attachment");
		}
		await comment(videoId, [mine.id]);
		const again = await api.call("/api/comments", {
			method: "POST",
			as: MEMBER,
			body: { videoId, text: "x", attachmentIds: [mine.id] },
		});
		expect(again.status).toBe(400);
	});

	it("attaches to an existing comment by its author and emits comment.attachment.added", async () => {
		const { videoId } = await world();
		const posted = await comment(videoId, []);
		const file = await uploaded(videoId);
		const res = await api.json<{ attachment: Attachment }>(`/api/attachments/${file.id}/complete`, {
			method: "POST",
			as: MEMBER,
			body: { commentId: posted.id },
		});
		expect(res.attachment.commentId).toBe(posted.id);
		expect(await eventTypes()).toContain("comment.attachment.added");

		const admins = await uploaded(videoId, ADMIN);
		const notAuthor = await api.call(`/api/attachments/${admins.id}/complete`, {
			method: "POST",
			as: ADMIN,
			body: { commentId: posted.id },
		});
		expect(notAuthor.status).toBe(403);
	});
});

describe("delete and cleanup", () => {
	it("lets the uploader or an admin delete, removing the object", async () => {
		const { cloud, videoId } = await world();
		const file = await uploaded(videoId);
		const posted = await comment(videoId, [file.id]);
		const key = `attachments/${videoId}/${file.id}/ref.png`;
		const res = await api.json<{ id: string; deleted: true; commentId: string | null }>(
			`/api/attachments/${file.id}`,
			{ method: "DELETE", as: MEMBER },
		);
		expect(res).toEqual({ id: file.id, deleted: true, commentId: posted.id });
		expect(cloud.deletedObjects).toContain(key);
		expect(await eventTypes()).toContain("comment.attachment.removed");
		const read = await api.json<{ comment: Comment }>(`/api/comments/${posted.id}`, { as: MEMBER });
		expect(read.comment.attachments).toEqual([]);

		const admins = await uploaded(videoId, ADMIN);
		await comment(videoId, [admins.id], ADMIN);
		const refused = await api.call(`/api/attachments/${admins.id}`, { method: "DELETE", as: MEMBER });
		expect(refused.status).toBe(403);
	});

	it("deleting a comment removes files, deleting its video retains them for recovery", async () => {
		const { cloud, videoId } = await world();
		const a = await uploaded(videoId);
		const posted = await comment(videoId, [a.id]);
		await api.json(`/api/comments/${posted.id}`, { method: "DELETE", as: MEMBER });
		expect(cloud.deletedObjects).toContain(`attachments/${videoId}/${a.id}/ref.png`);
		expect(await db().select().from(commentAttachments)).toEqual([]);

		const b = await uploaded(videoId);
		await comment(videoId, [b.id]);
		await api.json(`/api/videos/${videoId}`, { method: "DELETE", as: ADMIN });
		expect(cloud.deletedObjects).not.toContain(`attachments/${videoId}/${b.id}/ref.png`);
		expect(await db().select().from(commentAttachments)).toEqual([]);
		const { data } = await api.json<{ data: { id: string }[] }>("/api/trash");
		await api.json(`/api/trash/${data[0]?.id}/restore`, { method: "POST" });
		expect(await db().select().from(commentAttachments)).toMatchObject([{ id: b.id }]);
		await api.json(`/api/videos/${videoId}`, { method: "DELETE", as: ADMIN });
		await purgeExpiredTrash(makeEnv(), Date.now() + 31 * 86400000);
		expect(cloud.deletedObjects).toContain(`attachments/${videoId}/${b.id}/ref.png`);
		expect(await api.json("/api/trash")).toEqual({ data: [] });
	});

	it("sweeps unattached uploads after a day and orphans of deleted comments", async () => {
		const { cloud, videoId } = await world();
		const stale = await uploaded(videoId);
		const fresh = await uploaded(videoId);
		const orphan = await uploaded(videoId);
		await db()
			.update(commentAttachments)
			.set({ updatedAt: Date.now() - ATTACHMENT_PENDING_TTL_MS - 1 })
			.where(eq(commentAttachments.id, stale.id));
		await db()
			.update(commentAttachments)
			.set({ commentId: "gone" })
			.where(eq(commentAttachments.id, orphan.id));
		const swept = await sweepAttachments(makeEnv(), db());
		expect(swept).toBe(2);
		const left = (await db().select().from(commentAttachments)).map((r) => r.id);
		expect(left).toEqual([fresh.id]);
		expect(cloud.deletedObjects).toHaveLength(2);
	});
});

describe("folder-limited keys", () => {
	it("never reach attachments outside the key's folders", async () => {
		const { team, folderId, videoId } = await world();
		const hiddenFolder = await seedFolder(team.id, "Secret");
		const hiddenVideo = await seedVideo(hiddenFolder, { status: "ready" });
		const hidden = await uploaded(hiddenVideo);
		const hiddenComment = await comment(hiddenVideo, [hidden.id]);
		const visible = await uploaded(videoId);
		await comment(videoId, [visible.id]);

		const token = await seedKey(MEMBER, ["comments:read", "comments:write"], { folderIds: [folderId] });
		const key = (options = {}) => withKey(token, { envOverrides: CLOUD_VARS, ...options });

		expect((await api.call(`/api/attachments/${hidden.id}`, key())).status).toBe(404);
		expect((await api.call(`/api/videos/${hiddenVideo}/attachments`, key())).status).toBe(404);
		expect((await api.call(`/api/attachments/${hidden.id}`, key({ method: "DELETE" }))).status).toBe(404);
		expect(
			(await api.call(`/api/videos/${hiddenVideo}/attachments`, key({ method: "POST", body: PNG }))).status,
		).toBe(404);
		const mine = await api.json<Started>(
			`/api/videos/${videoId}/attachments`,
			key({ method: "POST", body: PNG }),
			201,
		);
		const attachToHidden = await api.call(
			`/api/attachments/${mine.attachment.id}/complete`,
			key({ method: "POST", body: { commentId: hiddenComment.id } }),
		);
		expect(attachToHidden.status).toBe(403);

		const list = await api.call(`/api/videos/${videoId}/attachments`, key());
		const text = await list.text();
		expect(list.status).toBe(200);
		expect(text).toContain(visible.id);
		expect(text).not.toContain(hidden.id);
	});
});
