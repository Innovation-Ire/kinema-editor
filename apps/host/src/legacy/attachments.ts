// Host attachment routes preserve the review contract with session-bound uploads.
// Start an upload (one authenticated PUT, or multipart parts
// for large files), complete it (checking the bytes reached R2), list and get
// with signed URLs, delete. Linking to a new comment happens in
// POST /comments (attachmentIds). Registry: shared/operations/attachments.ts.
import { and, asc, count, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { Hono } from "hono";
import type { z } from "zod";
import { ATTACHMENT_CONTENT_TYPES, type AttachmentKind, MAX_ATTACHMENT_BYTES } from "#shared/contract.ts";
import {
	ATTACHMENT_PART_SIZE_BYTES,
	ATTACHMENT_URL_TTL_SECONDS,
	type Attachment,
	type AttachmentUpload,
	completeAttachmentBody,
	createAttachmentBody,
} from "#shared/operations/attachments.ts";
import {
	afterResponse,
	getVideoOr404,
	isAdmin,
	parseBody,
	requireComment,
	runBatch,
} from "../../../worker/api/access.ts";
import {
	attachmentKey,
	linkAttachmentStatements,
	requireAttachable,
	toCommentAttachment,
} from "../../../worker/api/attachment-store.ts";
import { cursorOffset, offsetPage, operationQuery, parseQuery } from "../../../worker/api/conventions.ts";
import { hydrateComments, loadUsersById, toUserSummary } from "../../../worker/api/mappers.ts";
import { folderTeamId } from "../../../worker/api/video-store.ts";
import type { CommentRow, Db, UserRow, VideoRow } from "../../../worker/db/client.ts";
import { type CommentAttachmentRow, commentAttachments } from "../../../worker/db/schema/attachments.ts";
import { comments, users, videos } from "../../../worker/db/schema.ts";
import { emitEvent } from "../../../worker/events/emit.ts";
import { type AppEnv, apiError, newId } from "../../../worker/http.ts";
import { signalVideo } from "../../../worker/rooms/signal.ts";
import {
	abortMultipart,
	completeMultipart,
	deleteObjectS3,
	headObjectSize,
	presignGet,
	presignPut,
	R2Error,
	signUploadParts,
	startMultipart,
} from "./attachment-storage.ts";

export const attachmentsRoutes = new Hono<AppEnv>();

/** Unlinked attachments one user may have at once (uploads not yet on a comment). */
const MAX_PENDING_PER_USER = 50;

const MB = 1024 ** 2;

function kindOf(contentType: string): AttachmentKind {
	const kind = ATTACHMENT_CONTENT_TYPES[contentType.toLowerCase().split(";")[0]?.trim() ?? ""];
	if (!kind) {
		apiError(400, "invalid_attachment", `${contentType} can't be attached.`, {
			hint: "Attach an image (PNG, JPEG, WebP, GIF, AVIF, HEIC), a PDF or a clip (MP4, MOV, WebM).",
			details: { contentType, accepted: Object.keys(ATTACHMENT_CONTENT_TYPES) },
		});
	}
	return kind;
}

async function getAttachmentOr404(db: Db, id: string): Promise<CommentAttachmentRow> {
	const row = await db.select().from(commentAttachments).where(eq(commentAttachments.id, id)).get();
	if (!row) apiError(404, "not_found", "Attachment not found.");
	return row;
}

/** The API shape, with signed view and download URLs once the file is stored. */
async function toAttachment(
	env: Env,
	row: CommentAttachmentRow,
	uploader: UserRow | undefined,
	now = Date.now(),
): Promise<Attachment> {
	const ready = row.status === "ready";
	const [url, downloadUrl] = ready
		? await Promise.all([
				presignGet(env, row.key, {
					expiresInSeconds: ATTACHMENT_URL_TTL_SECONDS,
					responseContentType: row.contentType,
				}),
				presignGet(env, row.key, {
					expiresInSeconds: ATTACHMENT_URL_TTL_SECONDS,
					downloadFilename: row.filename,
				}),
			])
		: [null, null];
	return {
		...toCommentAttachment(row),
		videoId: row.videoId,
		commentId: row.commentId,
		status: row.status,
		uploadedBy: toUserSummary(uploader),
		createdAt: row.createdAt,
		url,
		downloadUrl,
		expiresAt: ready ? now + ATTACHMENT_URL_TTL_SECONDS * 1000 : null,
	};
}

async function shapeAttachments(
	env: Env,
	db: Db,
	rows: readonly CommentAttachmentRow[],
): Promise<Attachment[]> {
	const uploaders = await loadUsersById(
		db,
		rows.map((row) => row.uploaderId),
	);
	const now = Date.now();
	return await Promise.all(rows.map((row) => toAttachment(env, row, uploaders.get(row.uploaderId), now)));
}

function storageFailed(error: unknown): never {
	console.error("attachment storage call failed", error);
	apiError(502, "storage_error", "Storage didn't answer; nothing was changed.");
}

// ---------------------------------------------------------------------------
// POST /videos/:videoId/attachments

attachmentsRoutes.post("/videos/:videoId/attachments", async (c) => {
	const db = c.get("db");
	const user = c.get("user");
	requireComment(user);
	const body = await parseBody(c, createAttachmentBody);
	body.contentType = body.contentType.toLowerCase().split(";")[0]!.trim();
	const kind = kindOf(body.contentType);
	const max = MAX_ATTACHMENT_BYTES[kind];
	if (body.sizeBytes > max) {
		apiError(
			400,
			"invalid_attachment",
			`${kind === "video" ? "Clips" : kind === "pdf" ? "PDFs" : "Images"} can be at most ${max / MB} MB.`,
			{
				details: { sizeBytes: body.sizeBytes, maxBytes: max },
			},
		);
	}
	const [video, pending] = await Promise.all([
		getVideoOr404(db, c.req.param("videoId")),
		db
			.select({ n: count() })
			.from(commentAttachments)
			.where(and(eq(commentAttachments.uploaderId, user.id), isNull(commentAttachments.commentId)))
			.get(),
	]);
	if ((pending?.n ?? 0) >= MAX_PENDING_PER_USER) {
		apiError(
			400,
			"invalid_attachment",
			`You have ${MAX_PENDING_PER_USER} attachments not yet on a comment.`,
			{
				hint: "Post or delete them first; unattached uploads are deleted after a day.",
			},
		);
	}

	const id = newId();
	const key = attachmentKey(video.id, id, body.filename);
	const now = Date.now();
	const expiresAt = now + ATTACHMENT_URL_TTL_SECONDS * 1000;
	let upload: AttachmentUpload;
	let uploadId: string | null = null;
	try {
		if (body.sizeBytes <= ATTACHMENT_PART_SIZE_BYTES) {
			upload = {
				method: "put",
				url: await presignPut(c.env, key, ATTACHMENT_URL_TTL_SECONDS, body.sizeBytes, body.contentType),
				partSizeBytes: ATTACHMENT_PART_SIZE_BYTES,
				parts: [],
				expiresAt,
			};
		} else {
			uploadId = (await startMultipart(c.env, key, body.contentType, body.sizeBytes)).uploadId;
			const partCount = Math.ceil(body.sizeBytes / ATTACHMENT_PART_SIZE_BYTES);
			upload = {
				method: "multipart",
				url: null,
				partSizeBytes: ATTACHMENT_PART_SIZE_BYTES,
				parts: await signUploadParts(
					c.env,
					key,
					uploadId,
					Array.from({ length: partCount }, (_, i) => i + 1),
					ATTACHMENT_URL_TTL_SECONDS,
				),
				expiresAt,
			};
		}
	} catch (error) {
		if (error instanceof R2Error) storageFailed(error);
		throw error;
	}
	const row: CommentAttachmentRow = {
		id,
		videoId: video.id,
		commentId: null,
		uploaderId: user.id,
		uploaderKeyId: c.get("principal").key?.id ?? null,
		status: "uploading",
		kind,
		filename: body.filename,
		contentType: body.contentType.toLowerCase(),
		sizeBytes: body.sizeBytes,
		width: body.width ?? null,
		height: body.height ?? null,
		durationSeconds: body.durationSeconds ?? null,
		key,
		uploadId,
		position: 0,
		createdAt: now,
		updatedAt: now,
		completedAt: null,
	};
	await db.insert(commentAttachments).values(row);
	return c.json({ attachment: await toAttachment(c.env, row, user, now), upload }, 201);
});

// ---------------------------------------------------------------------------
// POST /attachments/:attachmentId/complete

type CompleteBody = z.output<typeof completeAttachmentBody>;

/** Multipart: stitch the parts. Then the object must exist with the declared size. */
async function finishUpload(env: Env, row: CommentAttachmentRow, body: CompleteBody): Promise<void> {
	try {
		if (row.uploadId) {
			const expected = Math.ceil(row.sizeBytes / ATTACHMENT_PART_SIZE_BYTES);
			const parts = [...(body.parts ?? [])].sort((a, b) => a.partNumber - b.partNumber);
			const numbers = parts.map((p) => p.partNumber);
			if (parts.length !== expected || numbers.some((n, i) => n !== i + 1)) {
				apiError(
					400,
					"incomplete_upload",
					`Send all ${expected} parts (1 to ${expected}), each once, with their ETags.`,
					{
						details: { expected, given: numbers },
					},
				);
			}
			await completeMultipart(env, row.key, row.uploadId, parts);
		}
		const size = await headObjectSize(env, row.key);
		if (size === null) {
			apiError(400, "incomplete_upload", "The file hasn't reached storage. Upload it, then complete again.", {
				hint: "PUT the file to the upload URL from POST /videos/:videoId/attachments (start again if it expired).",
			});
		}
		if (size !== row.sizeBytes) {
			apiError(400, "incomplete_upload", `Storage holds ${size} bytes, not the ${row.sizeBytes} declared.`, {
				hint: "Upload the whole file again, then complete.",
				details: { storedBytes: size, sizeBytes: row.sizeBytes },
			});
		}
	} catch (error) {
		if (error instanceof R2Error) {
			if (error.code === "InvalidPart" || error.code === "NoSuchUpload" || error.code === "EntityTooSmall") {
				apiError(400, "incomplete_upload", `Storage refused the parts: ${error.message}`, {
					hint: "Upload every part again and send the ETags their PUTs returned.",
				});
			}
			storageFailed(error);
		}
		throw error;
	}
}

attachmentsRoutes.post("/attachments/:attachmentId/complete", async (c) => {
	const db = c.get("db");
	const user = c.get("user");
	requireComment(user);
	const body = await parseBody(c, completeAttachmentBody);
	const current = await getAttachmentOr404(db, c.req.param("attachmentId"));
	if (current.uploaderId !== user.id) {
		apiError(403, "forbidden", "Only the uploader can complete an attachment.");
	}
	let row = current;
	if (current.status === "uploading") {
		await finishUpload(c.env, current, body);
		const now = Date.now();
		row = { ...current, status: "ready", uploadId: null, completedAt: now, updatedAt: now };
		await db
			.update(commentAttachments)
			.set({ status: "ready", uploadId: null, completedAt: now, updatedAt: now })
			.where(eq(commentAttachments.id, current.id));
	}

	if (body.commentId && row.commentId !== body.commentId) {
		const [comment, attached] = await Promise.all([
			db.select().from(comments).where(eq(comments.id, body.commentId)).get(),
			db
				.select({ n: count() })
				.from(commentAttachments)
				.where(eq(commentAttachments.commentId, body.commentId))
				.get(),
		]);
		if (!comment) apiError(404, "not_found", "Comment not found.");
		if (comment.authorId !== user.id) {
			apiError(403, "forbidden", "Only the comment's author can add files to it.", {
				hint: "Reply with the file instead.",
			});
		}
		const already = attached?.n ?? 0;
		requireAttachable([row], [row.id], { videoId: comment.videoId, userId: user.id, already });
		const now = Date.now();
		await runBatch(db, linkAttachmentStatements(db, comment.id, [row.id], already, now));
		row = { ...row, commentId: comment.id, position: already, updatedAt: now };
		const video = await getVideoOr404(db, comment.videoId);
		const [attachment, [shaped]] = await Promise.all([
			toAttachment(c.env, row, user),
			hydrateComments(db, [comment], [video]),
		]);
		await announce(c, video, comment, "comment.attachment.added", {
			attachment: toCommentAttachment(row),
			comment: shaped ?? null,
		});
		return c.json({ attachment });
	}
	return c.json({ attachment: await toAttachment(c.env, row, user) });
});

async function announce(
	c: Parameters<typeof emitEvent>[0],
	video: VideoRow,
	comment: Pick<CommentRow, "id">,
	type: "comment.attachment.added" | "comment.attachment.removed",
	data: Record<string, unknown>,
): Promise<void> {
	const db = c.get("db");
	afterResponse(c, signalVideo(c.env, video.id, { type: "comments.changed", videoId: video.id }));
	const teamId = await folderTeamId(db, video.projectId);
	if (teamId) {
		emitEvent(c, { type, teamId, folderId: video.projectId, videoId: video.id, commentId: comment.id, data });
	}
}

// ---------------------------------------------------------------------------
// GET /videos/:videoId/attachments

attachmentsRoutes.get("/videos/:videoId/attachments", async (c) => {
	const db = c.get("db");
	const query = parseQuery(c, operationQuery("attachments.list")) as {
		comment?: string;
		limit: number;
		cursor?: string;
	};
	const offset = cursorOffset(query.cursor);
	const videoId = c.req.param("videoId");
	// Only files on comments that still exist (a deleted comment's wait for cleanup).
	const where = and(
		eq(commentAttachments.videoId, videoId),
		eq(commentAttachments.status, "ready"),
		isNotNull(commentAttachments.commentId),
		query.comment ? eq(commentAttachments.commentId, query.comment) : undefined,
	);
	const order = [asc(comments.createdAt), asc(comments.id), asc(commentAttachments.position)];
	// The video (404), the page and its uploaders (keyed by the page as a subquery) in one batch.
	const [[video], rows, uploaderRows] = await db.batch([
		db.select({ id: videos.id }).from(videos).where(eq(videos.id, videoId)).limit(1),
		db
			.select({ attachment: commentAttachments })
			.from(commentAttachments)
			.innerJoin(comments, eq(comments.id, commentAttachments.commentId))
			.where(where)
			.orderBy(...order)
			.limit(query.limit + 1)
			.offset(offset),
		db
			.select()
			.from(users)
			.where(
				inArray(
					users.id,
					db
						.select({ id: commentAttachments.uploaderId })
						.from(commentAttachments)
						.innerJoin(comments, eq(comments.id, commentAttachments.commentId))
						.where(where)
						.orderBy(...order)
						.limit(query.limit)
						.offset(offset),
				),
			),
	]);
	if (!video) apiError(404, "not_found", "Video not found.");
	const page = offsetPage(
		rows.map((r) => r.attachment),
		query.limit,
		offset,
	);
	const uploaders = new Map(uploaderRows.map((u) => [u.id, u]));
	const now = Date.now();
	const data = await Promise.all(
		page.data.map((row) => toAttachment(c.env, row, uploaders.get(row.uploaderId), now)),
	);
	return c.json({ data, nextCursor: page.nextCursor });
});

// ---------------------------------------------------------------------------
// GET /attachments/:attachmentId

attachmentsRoutes.get("/attachments/:attachmentId", async (c) => {
	const db = c.get("db");
	const row = await getAttachmentOr404(db, c.req.param("attachmentId"));
	// Someone else's unfinished upload isn't anyone's business yet.
	if (row.commentId === null && row.uploaderId !== c.get("user").id) {
		apiError(404, "not_found", "Attachment not found.");
	}
	const [attachment] = await shapeAttachments(c.env, db, [row]);
	return c.json({ attachment });
});

// ---------------------------------------------------------------------------
// DELETE /attachments/:attachmentId

attachmentsRoutes.delete("/attachments/:attachmentId", async (c) => {
	const db = c.get("db");
	const user = c.get("user");
	const row = await getAttachmentOr404(db, c.req.param("attachmentId"));
	if (row.commentId === null && row.uploaderId !== user.id && !isAdmin(user)) {
		apiError(404, "not_found", "Attachment not found.");
	}
	if (row.uploaderId !== user.id && !isAdmin(user)) {
		apiError(403, "forbidden", "You can only remove files you attached.", {
			hint: "Ask the uploader or an admin to remove it.",
		});
	}
	// The object first: if storage fails, the row stays and the call can be retried.
	try {
		if (row.status === "uploading" && row.uploadId) await abortMultipart(c.env, row.key, row.uploadId);
		await deleteObjectS3(c.env, row.key);
	} catch (error) {
		if (error instanceof R2Error) storageFailed(error);
		throw error;
	}
	await db.delete(commentAttachments).where(eq(commentAttachments.id, row.id));
	if (row.commentId) {
		const video = await getVideoOr404(db, row.videoId);
		await announce(c, video, { id: row.commentId }, "comment.attachment.removed", {
			attachment: toCommentAttachment(row),
			commentId: row.commentId,
		});
	}
	return c.json({ id: row.id, deleted: true as const, commentId: row.commentId });
});
