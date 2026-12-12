// Media index: shots, sampled frames, shot tags and transcript chunks, plus
// one indexing run per video (apps/worker/media/index). Vectors live in Vectorize
// (binding MEDIA_INDEX); the rows here are the source of truth for what a
// search hit points at, and for which vector ids to delete when a run is
// superseded. Migration: migrations/0006_media_index.sql.
//
// No foreign keys (like the rest of the schema): rows of deleted videos are
// garbage-collected by the media index sweep, which also deletes their vectors.
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { INDEX_RUN_STATES, INDEX_STEP_STATES } from "#shared/operations/media-index.ts";

/** The current indexing run of each video (one row per video). */
export const mediaIndexRuns = sqliteTable(
	"media_index_runs",
	{
		videoId: text("video_id").primaryKey(),
		/** The folder written into the vectors' metadata; a moved video is re-indexed by the sweep. */
		folderId: text("folder_id").notNull(),
		/** The Mux asset indexed; a new asset (reprocess) starts a new generation. */
		assetId: text("asset_id").notNull(),
		/** INDEX_VERSION the run was built with; older runs are re-run by the sweep. */
		indexVersion: integer("index_version").notNull(),
		/** Bumped on every fresh run; vector ids and rows carry it so superseded ones can be deleted. */
		generation: integer("generation").notNull(),
		status: text("status", { enum: INDEX_RUN_STATES }).notNull(),
		shotsStatus: text("shots_status", { enum: INDEX_STEP_STATES }).notNull(),
		framesStatus: text("frames_status", { enum: INDEX_STEP_STATES }).notNull(),
		transcriptStatus: text("transcript_status", { enum: INDEX_STEP_STATES }).notNull(),
		shotCount: integer("shot_count").notNull().default(0),
		frameCount: integer("frame_count").notNull().default(0),
		chunkCount: integer("chunk_count").notNull().default(0),
		/** Whether to ask Mux for shots when the asset has none (backfill, manual re-index). */
		requestShots: integer("request_shots", { mode: "boolean" }).notNull().default(false),
		error: text("error"),
		/** A consumer holds the run until then; others back off. */
		leaseUntil: integer("lease_until"),
		/** A delayed re-check is already scheduled until then (one wait chain per video). */
		nextWakeAt: integer("next_wake_at"),
		queuedAt: integer("queued_at").notNull(),
		startedAt: integer("started_at"),
		completedAt: integer("completed_at"),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		index("media_index_runs_version_idx").on(t.indexVersion),
		index("media_index_runs_status_idx").on(t.status),
	],
);

/** Shots from Mux shot detection. Manual and person tags hang off them (shot_tags). */
export const videoShots = sqliteTable(
	"video_shots",
	{
		id: text("id").primaryKey(),
		videoId: text("video_id").notNull(),
		assetId: text("asset_id").notNull(),
		generation: integer("generation").notNull(),
		idx: integer("idx").notNull(),
		startSeconds: real("start_seconds").notNull(),
		endSeconds: real("end_seconds").notNull(),
		/** Mux's contact sheet of the shot (1 frame per second, WebP), signed by Mux. */
		previewUrl: text("preview_url"),
		previewExpiresAt: integer("preview_expires_at"),
		/** The indexed frame that stands for the shot (its thumbnail), seconds. */
		frameSeconds: real("frame_seconds"),
		/** Embedding of the contact sheet; null when it couldn't be embedded. */
		vectorId: text("vector_id"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("video_shots_video_idx").on(t.videoId, t.assetId, t.idx),
		index("video_shots_vector_idx").on(t.vectorId),
	],
);

/** Tags on shots: `auto` from the label list, `tag` and `person` set by people. */
export const shotTags = sqliteTable(
	"shot_tags",
	{
		shotId: text("shot_id").notNull(),
		videoId: text("video_id").notNull(),
		kind: text("kind", { enum: ["auto", "tag", "person"] }).notNull(),
		/** As written (display). */
		tag: text("tag").notNull(),
		/** Lowercased, for matching. */
		tagKey: text("tag_key").notNull(),
		/** Label score (z-score across the label list) for auto tags; null for manual ones. */
		score: real("score"),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.shotId, t.kind, t.tagKey] }),
		index("shot_tags_key_idx").on(t.tagKey),
		index("shot_tags_video_idx").on(t.videoId),
	],
);

/** Sampled frames: cached in R2, embedded into Vectorize. */
export const videoFrames = sqliteTable(
	"video_frames",
	{
		videoId: text("video_id").notNull(),
		generation: integer("generation").notNull(),
		assetId: text("asset_id").notNull(),
		seconds: real("seconds").notNull(),
		shotId: text("shot_id"),
		r2Key: text("r2_key").notNull(),
		vectorId: text("vector_id").notNull(),
		/** Auto tags of this frame, best first. */
		tags: text("tags", { mode: "json" }).$type<string[]>().notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.videoId, t.generation, t.seconds] }),
		uniqueIndex("video_frames_vector_idx").on(t.vectorId),
	],
);

/** 30-second chunks of the transcript, embedded for spoken search. */
export const transcriptChunks = sqliteTable(
	"transcript_chunks",
	{
		videoId: text("video_id").notNull(),
		generation: integer("generation").notNull(),
		idx: integer("idx").notNull(),
		startSeconds: real("start_seconds").notNull(),
		endSeconds: real("end_seconds").notNull(),
		text: text("text").notNull(),
		vectorId: text("vector_id").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.videoId, t.generation, t.idx] }),
		uniqueIndex("transcript_chunks_vector_idx").on(t.vectorId),
	],
);

export type MediaIndexRunRow = typeof mediaIndexRuns.$inferSelect;
export type VideoShotRow = typeof videoShots.$inferSelect;
export type VideoFrameRow = typeof videoFrames.$inferSelect;
export type TranscriptChunkRow = typeof transcriptChunks.$inferSelect;
export type ShotTagRow = typeof shotTags.$inferSelect;
