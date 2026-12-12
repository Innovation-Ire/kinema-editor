// Storage area tables (migrations/0009_storage.sql): storage jobs (moving a
// file between R2 storage classes, re-hashing it), exported clips and the
// team's lifecycle policy. Columns the area adds to `video_files` live in
// ../schema.ts, marked "Storage area".

import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Queued work on one stored file. `state` is the job's checkpoint (a
 * multipart copy's uploadId and finished parts, a hash's offset and state),
 * so a job interrupted by the queue's time limit resumes where it stopped.
 */
export const storageJobs = sqliteTable(
	"storage_jobs",
	{
		id: text("id").primaryKey(),
		kind: text("kind", { enum: ["storage_class", "verify"] }).notNull(),
		videoId: text("video_id").notNull(),
		role: text("role", { enum: ["source", "proxy"] }).notNull(),
		status: text("status", { enum: ["queued", "running", "succeeded", "failed"] }).notNull(),
		/** The object key when the job was queued; the job fails if the file is replaced. */
		key: text("key").notNull(),
		targetClass: text("target_class", { enum: ["Standard", "InfrequentAccess"] }),
		bytesTotal: integer("bytes_total"),
		bytesDone: integer("bytes_done").notNull().default(0),
		state: text("state", { mode: "json" }).$type<Record<string, unknown>>(),
		result: text("result", { mode: "json" }).$type<Record<string, unknown>>(),
		error: text("error"),
		attempts: integer("attempts").notNull().default(0),
		requestedByUserId: text("requested_by_user_id"),
		requestedByKeyId: text("requested_by_key_id"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		finishedAt: integer("finished_at"),
	},
	(t) => [
		index("storage_jobs_file_idx").on(t.videoId, t.role, t.status),
		index("storage_jobs_status_idx").on(t.status, t.updatedAt),
	],
);

/** POST /videos/:id/clips: a time range of a video exported as a file. */
export const clips = sqliteTable(
	"clips",
	{
		id: text("id").primaryKey(),
		videoId: text("video_id").notNull(),
		source: text("source", { enum: ["review", "original"] }).notNull(),
		startSeconds: real("start_seconds").notNull(),
		endSeconds: real("end_seconds").notNull(),
		status: text("status", { enum: ["preparing", "ready", "failed", "expired"] }).notNull(),
		/** review: the Mux clip asset, its signed playback id and the MP4 rendition's name. */
		muxAssetId: text("mux_asset_id"),
		muxPlaybackId: text("mux_playback_id"),
		renditionName: text("rendition_name"),
		/** original: the R2 object the URL points at. */
		key: text("key"),
		filename: text("filename"),
		sizeBytes: integer("size_bytes"),
		/** original: the MP4 range hint (apps/worker/media/mp4-index.ts) computed at creation. */
		rangeHint: text("range_hint", { mode: "json" }).$type<{
			byteRange: { start: number; end: number } | null;
			allIntra: boolean | null;
		}>(),
		error: text("error"),
		lastPolledAt: integer("last_polled_at"),
		requestedByUserId: text("requested_by_user_id"),
		requestedByKeyId: text("requested_by_key_id"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		readyAt: integer("ready_at"),
	},
	(t) => [
		index("clips_video_idx").on(t.videoId, t.createdAt),
		index("clips_status_idx").on(t.status, t.lastPolledAt),
		index("clips_mux_asset_idx").on(t.muxAssetId),
	],
);

/** The team's storage-class policy (one row per team), applied as R2 lifecycle rules. */
export const storagePolicies = sqliteTable("storage_policies", {
	teamId: text("team_id").primaryKey(),
	/** StoragePolicy (shared/schemas/storage.ts). */
	policy: text("policy", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
	updatedAt: integer("updated_at").notNull(),
	updatedByUserId: text("updated_by_user_id"),
	/** When the rules were last written to the bucket; null if only saved. */
	appliedAt: integer("applied_at"),
});
