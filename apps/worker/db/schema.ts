// D1 schema (Drizzle). Migrations are generated into ../../../migrations with
// `pnpm db:generate` and applied with `pnpm db:migrate:local|remote`.
// The API shapes these rows into the types in shared/contract.ts.

import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const users = sqliteTable(
	"users",
	{
		id: text("id").primaryKey(),
		email: text("email").notNull(),
		name: text("name").notNull(),
		avatarUrl: text("avatar_url"),
		role: text("role", { enum: ["admin", "member", "viewer"] })
			.notNull()
			.default("member"),
		createdAt: integer("created_at").notNull(),
		/** Set when an admin removes the user: sign-in and their API keys stop working. */
		removedAt: integer("removed_at"),
		// Two more columns, email_verified and updated_at (migration 0013), are
		// Better Auth's alone: see authUsers in apps/worker/signin/better-auth.ts.
	},
	(t) => [uniqueIndex("users_email_idx").on(t.email)],
);

/** Every user can see every team. Kinema starts with a single team. The API calls folders "folders". */
export const teams = sqliteTable(
	"teams",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		createdAt: integer("created_at").notNull(),
		/** null until the team is first renamed; the API falls back to createdAt. */
		updatedAt: integer("updated_at"),
	},
	(t) => [uniqueIndex("teams_slug_idx").on(t.slug)],
);

export const projects = sqliteTable(
	"projects",
	{
		id: text("id").primaryKey(),
		teamId: text("team_id").notNull(),
		parentId: text("parent_id"),
		name: text("name").notNull(),
		description: text("description"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [index("projects_team_parent_idx").on(t.teamId, t.parentId)],
);

export const videos = sqliteTable(
	"videos",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id").notNull(),
		kind: text("kind", { enum: ["cut", "raw"] }).notNull(),
		title: text("title").notNull(),
		metadata: text("metadata", { mode: "json" }).$type<Record<string, string>>(),
		description: text("description"),
		status: text("status", { enum: ["uploading", "processing", "ready", "failed"] }).notNull(),
		workflowStatus: text("workflow_status", { enum: ["review", "rework", "done"] })
			.notNull()
			.default("review"),
		resolutionTier: text("resolution_tier", { enum: ["1080p", "2160p"] }).notNull(),
		versionStackId: text("version_stack_id").notNull(),
		versionNumber: integer("version_number").notNull(),
		/** Name of this alternative within its version; null for an unlabelled video. */
		variant: text("variant"),
		/** The variant chosen for its version (at most one per version). */
		picked: integer("picked", { mode: "boolean" }).notNull().default(false),
		/**
		 * null on the stack's head (the picked, or only, or newest variant of the
		 * highest version); every other video in the stack points at the head.
		 * apps/worker/api/video-store.ts keeps it right after every stack change.
		 */
		supersededById: text("superseded_by_id"),
		durationSeconds: real("duration_seconds"),
		width: integer("width"),
		height: integer("height"),
		frameRate: real("frame_rate"),
		codec: text("codec"),
		/** Poster frame time in seconds; null means Mux's default. */
		thumbnailTimeSeconds: real("thumbnail_time_seconds"),
		muxAssetId: text("mux_asset_id"),
		muxPlaybackId: text("mux_playback_id"),
		/** Which file the current Mux asset was made from. */
		muxInputRole: text("mux_input_role", { enum: ["source", "proxy"] }),
		/** Asset being built by `reprocess`; swapped in when ready. */
		pendingMuxAssetId: text("pending_mux_asset_id"),
		pendingResolutionTier: text("pending_resolution_tier", { enum: ["1080p", "2160p"] }),
		muxLastPolledAt: integer("mux_last_polled_at"),
		errorMessage: text("error_message"),
		uploadedById: text("uploaded_by_id").notNull(),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		index("videos_project_idx").on(t.projectId, t.supersededById),
		index("videos_stack_idx").on(t.versionStackId, t.versionNumber),
		index("videos_mux_asset_idx").on(t.muxAssetId),
		index("videos_pending_mux_asset_idx").on(t.pendingMuxAssetId),
		index("videos_status_idx").on(t.status, t.muxLastPolledAt),
		index("videos_updated_idx").on(t.updatedAt),
		// One video per (stack, version, variant); at most one unlabelled video per version.
		uniqueIndex("videos_stack_version_variant_idx").on(
			t.versionStackId,
			t.versionNumber,
			sql`coalesce(${t.variant}, '')`,
		),
	],
);

/** The original (`source`) and review copy (`proxy`) of a video, in R2. */
export const videoFiles = sqliteTable(
	"video_files",
	{
		videoId: text("video_id").notNull(),
		role: text("role", { enum: ["source", "proxy"] }).notNull(),
		status: text("status", { enum: ["missing", "uploading", "ready", "failed"] }).notNull(),
		key: text("key"),
		filename: text("filename"),
		contentType: text("content_type"),
		sizeBytes: integer("size_bytes"),
		uploadId: text("upload_id"),
		partSizeBytes: integer("part_size_bytes"),
		partCount: integer("part_count"),
		/** Parts confirmed by the client so far, for progress display. */
		uploadedParts: integer("uploaded_parts").notNull().default(0),
		/** Pixel size as the uploader probed it (display orientation); null if it didn't say. */
		width: integer("width"),
		height: integer("height"),
		/** multipart | put | import; null before the first upload. */
		method: text("method", { enum: ["multipart", "put", "import"] }),
		/** Bytes received so far by a PUT or import (multipart progress is uploadedParts). */
		uploadedBytes: integer("uploaded_bytes"),
		/** Hex SHA-256 as the uploader reported it (verified by storage for PUT uploads). */
		sha256: text("sha256"),
		/** Origin and path of an import's source URL; never the query string (it may hold a signature). */
		importUrl: text("import_url"),
		/** Why the last upload or import failed. */
		error: text("error"),
		updatedAt: integer("updated_at").notNull(),
		// --- Storage area (migrations/0009_storage.sql; apps/worker/api/storage.ts) ---
		/** R2 storage class as last set or seen by head(): Standard | InfrequentAccess. */
		storageClass: text("storage_class", { enum: ["Standard", "InfrequentAccess"] })
			.notNull()
			.default("Standard"),
		/** When the cron last compared storageClass with R2 (lifecycle rules move objects silently). */
		storageClassCheckedAt: integer("storage_class_checked_at"),
		/** When the stored object was last re-hashed (POST /videos/:id/files/:role/verify). */
		sha256VerifiedAt: integer("sha256_verified_at"),
		/** match | mismatch | recorded (there was no sha256 to compare; the computed one was stored). */
		sha256VerifyResult: text("sha256_verify_result", { enum: ["match", "mismatch", "recorded"] }),
		/** The SHA-256 the last verification computed (hex). */
		sha256Actual: text("sha256_actual"),
		/** Camera metadata (shared/camera.ts CameraMetadataFull), validated JSON. */
		camera: text("camera", { mode: "json" }).$type<unknown>(),
		// --- end storage area ---
	},
	(t) => [
		primaryKey({ columns: [t.videoId, t.role] }),
		index("video_files_status_idx").on(t.status, t.updatedAt),
		index("video_files_class_check_idx").on(t.status, t.storageClassCheckedAt),
		index("video_files_upload_idx").on(t.uploadId),
		// GET /files?sha256= (migrations/0012_video_files_sha256.sql).
		index("video_files_sha256_idx").on(t.sha256).where(sql`${t.sha256} is not null`),
	],
);

/** Cut <-> raw clips it was edited from. */
export const videoLinks = sqliteTable(
	"video_links",
	{
		cutId: text("cut_id").notNull(),
		rawId: text("raw_id").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.cutId, t.rawId] }), index("video_links_raw_idx").on(t.rawId)],
);

export const comments = sqliteTable(
	"comments",
	{
		id: text("id").primaryKey(),
		videoId: text("video_id").notNull(),
		parentId: text("parent_id"),
		authorId: text("author_id").notNull(),
		text: text("text").notNull(),
		timestampSeconds: real("timestamp_seconds").notNull(),
		resolved: integer("resolved", { mode: "boolean" }).notNull().default(false),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		/** Set when the text changes; resolving or reopening leaves it alone. */
		editedAt: integer("edited_at"),
		/** The API key it was posted with, if any (agents); null for people in the app. */
		authorKeyId: text("author_key_id"),
		/** A span of the video instead of a moment, in seconds. Both or neither. */
		rangeStart: real("range_start"),
		rangeEnd: real("range_end"),
		/** A drawing on the frame (shared/annotations.ts), validated JSON. */
		annotation: text("annotation", { mode: "json" }).$type<unknown>(),
	},
	(t) => [
		index("comments_video_idx").on(t.videoId, t.timestampSeconds),
		index("comments_parent_idx").on(t.parentId),
		index("comments_created_idx").on(t.createdAt),
	],
);

// ---------------------------------------------------------------------------
// Public API (shared/api.ts). JSON columns hold arrays; null means "no limit".

/** Every write, by whom and from where. */
export const auditLog = sqliteTable(
	"audit_log",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		teamId: text("team_id"),
		createdAt: integer("created_at").notNull(),
		userId: text("user_id").notNull(),
		keyId: text("key_id"),
		operation: text("operation").notNull(),
		method: text("method").notNull(),
		path: text("path").notNull(),
		status: integer("status").notNull(),
		ip: text("ip"),
		userAgent: text("user_agent"),
		requestId: text("request_id"),
		targetIds: text("target_ids", { mode: "json" }).$type<string[]>().notNull(),
	},
	(t) => [
		index("audit_log_created_idx").on(t.createdAt),
		index("audit_log_key_idx").on(t.keyId, t.id),
		index("audit_log_user_idx").on(t.userId, t.id),
	],
);

/** Idempotency-Key replay store for POSTs, kept 24 hours. */
export const idempotencyKeys = sqliteTable(
	"idempotency_keys",
	{
		/** The API key id, or the user id for Access requests. */
		principal: text("principal").notNull(),
		key: text("key").notNull(),
		requestHash: text("request_hash").notNull(),
		status: integer("status").notNull(),
		responseBody: text("response_body").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.principal, t.key] }), index("idempotency_created_idx").on(t.createdAt)],
);

/** Append-only event log. `id` is the cursor. */
export const events = sqliteTable(
	"events",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		teamId: text("team_id").notNull(),
		type: text("type").notNull(),
		createdAt: integer("created_at").notNull(),
		projectId: text("project_id"),
		videoId: text("video_id"),
		commentId: text("comment_id"),
		actorUserId: text("actor_user_id"),
		actorKeyId: text("actor_key_id"),
		data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
	},
	(t) => [index("events_team_idx").on(t.teamId, t.id), index("events_created_idx").on(t.createdAt)],
);

/** Outgoing webhook subscriptions. */
export const webhooks = sqliteTable(
	"webhooks",
	{
		id: text("id").primaryKey(),
		url: text("url").notNull(),
		description: text("description"),
		/** HMAC signing secret; shown to the owner once, at creation and rotation. */
		secret: text("secret").notNull(),
		eventTypes: text("event_types", { mode: "json" }).$type<string[] | null>(),
		folderIds: text("folder_ids", { mode: "json" }).$type<string[] | null>(),
		ownerUserId: text("owner_user_id").notNull(),
		createdByKeyId: text("created_by_key_id"),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		disabledReason: text("disabled_reason"),
		failingSince: integer("failing_since"),
		createdAt: integer("created_at").notNull(),
		lastDeliveryAt: integer("last_delivery_at"),
		lastDeliveryStatus: integer("last_delivery_status"),
	},
	(t) => [index("webhooks_owner_idx").on(t.ownerUserId)],
);

export const webhookDeliveries = sqliteTable(
	"webhook_deliveries",
	{
		id: text("id").primaryKey(),
		webhookId: text("webhook_id").notNull(),
		eventId: integer("event_id").notNull(),
		eventType: text("event_type").notNull(),
		attempt: integer("attempt").notNull(),
		status: integer("status"),
		error: text("error"),
		durationMs: integer("duration_ms"),
		createdAt: integer("created_at").notNull(),
		nextAttemptAt: integer("next_attempt_at"),
		/** Sent by POST /webhooks/:id/test. */
		test: integer("test", { mode: "boolean" }).notNull().default(false),
	},
	(t) => [index("webhook_deliveries_webhook_idx").on(t.webhookId, t.createdAt)],
);

/**
 * Transcript text, indexed when a transcript is first fetched from Mux
 * (apps/worker/api/agent-media.ts) so GET /search can find spoken words. One row
 * per cue; replaced whenever the video's asset changes.
 */
export const transcriptSegments = sqliteTable(
	"transcript_segments",
	{
		videoId: text("video_id").notNull(),
		assetId: text("asset_id").notNull(),
		idx: integer("idx").notNull(),
		startSeconds: real("start_seconds").notNull(),
		endSeconds: real("end_seconds").notNull(),
		text: text("text").notNull(),
	},
	(t) => [primaryKey({ columns: [t.videoId, t.idx] })],
);
