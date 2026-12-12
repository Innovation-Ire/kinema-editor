// Comment attachment helpers shared by the attachment routes, comment
// hydration (mappers.ts), comment and video deletes and the hourly sweep. No
// routes here: apps/worker/api/attachments.ts.
//
// Bytes go browser/CLI -> R2 over presigned URLs (one PUT, or multipart parts
// for files over ATTACHMENT_PART_SIZE_BYTES), so the Worker checks and
// deletes objects through the S3 API, the endpoint the bytes were sent to.
import { and, asc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { type CommentAttachment, MAX_ATTACHMENTS_PER_COMMENT } from "#shared/contract.ts";
import { ATTACHMENT_PENDING_TTL_MS } from "#shared/operations/attachments.ts";
import type { Db } from "../db/client.ts";
import { type CommentAttachmentRow, commentAttachments } from "../db/schema/attachments.ts";
import { apiError } from "../http.ts";
import { abortMultipart, deleteObjectS3 } from "../storage/r2.ts";
import { chunk } from "./access.ts";
import { sanitizeFilename } from "./files.ts";

/** `attachments/<videoId>/<attachmentId>/<filename>`. */
export function attachmentKey(videoId: string, attachmentId: string, filename: string): string {
	return `attachments/${videoId}/${attachmentId}/${sanitizeFilename(filename)}`;
}

export function toCommentAttachment(row: CommentAttachmentRow): CommentAttachment {
	return {
		id: row.id,
		kind: row.kind,
		filename: row.filename,
		contentType: row.contentType,
		sizeBytes: row.sizeBytes,
		width: row.width,
		height: row.height,
		durationSeconds: row.durationSeconds,
	};
}

/** Ready attachments per comment, in order. One query per 90 comments, all in parallel. */
export async function loadCommentAttachments(
	db: Db,
	commentIds: readonly string[],
): Promise<Map<string, CommentAttachment[]>> {
	const out = new Map<string, CommentAttachment[]>();
	if (commentIds.length === 0) return out;
	const parts = await Promise.all(
		chunk([...new Set(commentIds)]).map((part) =>
			db
				.select()
				.from(commentAttachments)
				.where(and(inArray(commentAttachments.commentId, part), eq(commentAttachments.status, "ready")))
				.orderBy(asc(commentAttachments.position), asc(commentAttachments.createdAt)),
		),
	);
	return attachmentsByComment(parts.flat());
}

/** Attachment rows (already ordered) grouped per comment, shaped. */
export function attachmentsByComment(
	rows: readonly CommentAttachmentRow[],
): Map<string, CommentAttachment[]> {
	const out = new Map<string, CommentAttachment[]>();
	for (const row of rows) {
		if (!row.commentId) continue;
		const list = out.get(row.commentId) ?? [];
		list.push(toCommentAttachment(row));
		out.set(row.commentId, list);
	}
	return out;
}

/** Deletes stored objects (aborting unfinished multipart uploads), then the rows. Best effort per object. */
export async function purgeAttachmentRows(
	env: Env,
	db: Db,
	rows: readonly CommentAttachmentRow[],
): Promise<void> {
	if (rows.length === 0) return;
	const removed: string[] = [];
	await Promise.all(
		rows.map(async (row) => {
			try {
				if (row.status === "uploading" && row.uploadId) await abortMultipart(env, row.key, row.uploadId);
				await deleteObjectS3(env, row.key);
				removed.push(row.id);
			} catch (error) {
				// Left for the hourly sweep to retry.
				console.error("attachment cleanup failed", row.id, error);
			}
		}),
	);
	for (const part of chunk(removed)) {
		await db.delete(commentAttachments).where(inArray(commentAttachments.id, part));
	}
}

/** After comments are deleted: their attachments and files. */
export async function purgeCommentAttachments(
	env: Env,
	db: Db,
	commentIds: readonly string[],
): Promise<void> {
	const rows: CommentAttachmentRow[] = [];
	for (const part of chunk([...new Set(commentIds)])) {
		rows.push(
			...(await db.select().from(commentAttachments).where(inArray(commentAttachments.commentId, part))),
		);
	}
	await purgeAttachmentRows(env, db, rows);
}

const SWEEP_BATCH = 100;

/**
 * Hourly: attachments never put on a comment within a day, and attachments
 * whose comment or video is gone (a delete whose cleanup failed, a folder
 * delete). Returns how many rows it looked at.
 */
export async function sweepAttachments(env: Env, db: Db, now = Date.now()): Promise<number> {
	const rows = await db
		.select()
		.from(commentAttachments)
		.where(
			or(
				and(
					isNull(commentAttachments.commentId),
					lt(commentAttachments.updatedAt, now - ATTACHMENT_PENDING_TTL_MS),
				),
				and(
					isNotNull(commentAttachments.commentId),
					sql`not exists (select 1 from comments c where c.id = ${commentAttachments.commentId})`,
				),
				sql`not exists (select 1 from videos v where v.id = ${commentAttachments.videoId})`,
			),
		)
		.limit(SWEEP_BATCH);
	await purgeAttachmentRows(env, db, rows);
	return rows.length;
}

/** Attachment rows by id (any state), for linking them to a comment. */
export async function loadAttachmentRows(db: Db, ids: readonly string[]): Promise<CommentAttachmentRow[]> {
	if (ids.length === 0) return [];
	const parts = await Promise.all(
		chunk([...new Set(ids)]).map((part) =>
			db.select().from(commentAttachments).where(inArray(commentAttachments.id, part)),
		),
	);
	return parts.flat();
}

/**
 * 400 invalid_attachment unless every id is a ready attachment the user
 * uploaded to this video and not yet on a comment, and the comment stays
 * within MAX_ATTACHMENTS_PER_COMMENT (`already` = files it has now).
 */
export function requireAttachable(
	rows: readonly CommentAttachmentRow[],
	ids: readonly string[],
	target: { videoId: string; userId: string; already: number },
): void {
	if (target.already + ids.length > MAX_ATTACHMENTS_PER_COMMENT) {
		apiError(400, "invalid_attachment", `A comment can carry at most ${MAX_ATTACHMENTS_PER_COMMENT} files.`, {
			details: { max: MAX_ATTACHMENTS_PER_COMMENT, already: target.already, adding: ids.length },
		});
	}
	const byId = new Map(rows.map((row) => [row.id, row]));
	for (const id of ids) {
		const row = byId.get(id);
		const why = !row
			? "doesn't exist"
			: row.uploaderId !== target.userId
				? "was uploaded by someone else"
				: row.videoId !== target.videoId
					? "was uploaded to another video"
					: row.status !== "ready"
						? "hasn't finished uploading (POST /attachments/:attachmentId/complete)"
						: row.commentId !== null
							? "is already on a comment"
							: null;
		if (why) apiError(400, "invalid_attachment", `Attachment ${id} ${why}.`, { details: { id } });
	}
}

/** Statements that put `ids` on the comment, in that order after its `already` files. */
export function linkAttachmentStatements(
	db: Db,
	commentId: string,
	ids: readonly string[],
	already: number,
	now: number,
): BatchItem<"sqlite">[] {
	return ids.map((id, i) =>
		db
			.update(commentAttachments)
			.set({ commentId, position: already + i, updatedAt: now })
			.where(and(eq(commentAttachments.id, id), isNull(commentAttachments.commentId))),
	);
}
