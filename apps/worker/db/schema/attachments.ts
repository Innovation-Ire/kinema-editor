// Comment attachments (migrations/0010_comment_attachments.sql): images,
// PDFs and short reference clips stored in R2 under attachments/. Routes:
// apps/worker/api/attachments.ts; helpers: apps/worker/api/attachment-store.ts.

import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * One file on a comment. It is uploaded before the comment exists: a row
 * starts `uploading` with commentId null, turns `ready` on complete, and is
 * linked when the comment is posted (comments.create `attachmentIds`) or
 * attached to an existing comment by its author. Unlinked rows older than a
 * day, and rows whose comment or video is gone, are swept with their objects.
 */
export const commentAttachments = sqliteTable(
	"comment_attachments",
	{
		id: text("id").primaryKey(),
		videoId: text("video_id").notNull(),
		commentId: text("comment_id"),
		uploaderId: text("uploader_id").notNull(),
		uploaderKeyId: text("uploader_key_id"),
		status: text("status", { enum: ["uploading", "ready"] }).notNull(),
		kind: text("kind", { enum: ["image", "pdf", "video"] }).notNull(),
		filename: text("filename").notNull(),
		contentType: text("content_type").notNull(),
		sizeBytes: integer("size_bytes").notNull(),
		width: integer("width"),
		height: integer("height"),
		durationSeconds: real("duration_seconds"),
		/** R2 object key: attachments/<videoId>/<id>/<filename>. */
		key: text("key").notNull(),
		/** The R2 multipart upload id while a large file is uploading. */
		uploadId: text("upload_id"),
		/** Order on the comment (the order of attachmentIds). */
		position: integer("position").notNull().default(0),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		completedAt: integer("completed_at"),
	},
	(t) => [
		index("comment_attachments_comment_idx").on(t.commentId, t.position),
		index("comment_attachments_video_idx").on(t.videoId, t.createdAt),
		index("comment_attachments_status_idx").on(t.status, t.updatedAt),
	],
);

export type CommentAttachmentRow = typeof commentAttachments.$inferSelect;
