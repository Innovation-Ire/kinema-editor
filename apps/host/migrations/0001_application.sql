-- Native PostgreSQL clean-install schema. Legacy epoch milliseconds use bigint.
-- D1 history remains unchanged; no SQLite SQL is executed by the host.

CREATE TABLE "accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" bigint,
	"refresh_token_expires_at" bigint,
	"scope" text,
	"password" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "apikeys" (
	"id" text PRIMARY KEY NOT NULL,
	"config_id" text DEFAULT 'default' NOT NULL,
	"name" text,
	"start" text,
	"reference_id" text NOT NULL,
	"prefix" text,
	"key" text NOT NULL,
	"refill_interval" bigint,
	"refill_amount" bigint,
	"last_refill_at" bigint,
	"enabled" boolean DEFAULT true NOT NULL,
	"rate_limit_enabled" boolean DEFAULT true NOT NULL,
	"rate_limit_time_window" bigint,
	"rate_limit_max" bigint,
	"request_count" bigint DEFAULT 0 NOT NULL,
	"remaining" bigint,
	"last_request" bigint,
	"expires_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"permissions" jsonb,
	"metadata" jsonb
);

CREATE TABLE "audit_log" (
	"id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY NOT NULL,
	"team_id" text,
	"created_at" bigint NOT NULL,
	"user_id" text NOT NULL,
	"key_id" text,
	"operation" text NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"status" bigint NOT NULL,
	"ip" text,
	"user_agent" text,
	"target_ids" jsonb NOT NULL
, "request_id" text);

CREATE TABLE "clips" (
	"id" text PRIMARY KEY NOT NULL,
	"video_id" text NOT NULL,
	"source" text NOT NULL,
	"start_seconds" double precision NOT NULL,
	"end_seconds" double precision NOT NULL,
	"status" text NOT NULL,
	"mux_asset_id" text,
	"mux_playback_id" text,
	"rendition_name" text,
	"key" text,
	"filename" text,
	"size_bytes" bigint,
	"range_hint" jsonb,
	"error" text,
	"last_polled_at" bigint,
	"requested_by_user_id" text,
	"requested_by_key_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"ready_at" bigint
);

CREATE TABLE "collection_videos" (
	"collection_id" text NOT NULL,
	"video_id" text NOT NULL,
	"position" bigint NOT NULL,
	"added_at" bigint NOT NULL,
	PRIMARY KEY("collection_id", "video_id")
);

CREATE TABLE "collections" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"project_id" text,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"filter" jsonb,
	"created_by_id" text NOT NULL,
	"created_by_key_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "comment_attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"video_id" text NOT NULL,
	"comment_id" text,
	"uploader_id" text NOT NULL,
	"uploader_key_id" text,
	"status" text NOT NULL,
	"kind" text NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"width" bigint,
	"height" bigint,
	"duration_seconds" double precision,
	"key" text NOT NULL,
	"upload_id" text,
	"position" bigint DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"completed_at" bigint
);

CREATE TABLE "comment_mentions" (
	"comment_id" text NOT NULL,
	"user_id" text NOT NULL,
	"position" bigint NOT NULL,
	"text_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	PRIMARY KEY("comment_id", "user_id")
);

CREATE TABLE "comment_reactions" (
	"comment_id" text NOT NULL,
	"user_id" text NOT NULL,
	"emoji" text NOT NULL,
	"created_at" bigint NOT NULL,
	PRIMARY KEY("comment_id", "user_id", "emoji")
);

CREATE TABLE "comments" (
	"id" text PRIMARY KEY NOT NULL,
	"video_id" text NOT NULL,
	"parent_id" text,
	"author_id" text NOT NULL,
	"text" text NOT NULL,
	"timestamp_seconds" double precision NOT NULL,
	"resolved" boolean DEFAULT false NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
, "edited_at" bigint, "author_key_id" text, "range_start" double precision, "range_end" double precision, "annotation" jsonb);

CREATE TABLE "events" (
	"id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"type" text NOT NULL,
	"created_at" bigint NOT NULL,
	"project_id" text,
	"video_id" text,
	"comment_id" text,
	"actor_user_id" text,
	"actor_key_id" text,
	"data" jsonb NOT NULL
);

CREATE TABLE "idempotency_keys" (
	"principal" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status" bigint NOT NULL,
	"response_body" text NOT NULL,
	"created_at" bigint NOT NULL,
	PRIMARY KEY("principal", "key")
);

CREATE TABLE "invites" (
	"id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"email" text,
	"role" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"accepted_at" bigint,
	"accepted_by_user_id" text,
	"claim_id" text,
	"revoked_at" bigint
);

CREATE TABLE "media_index_runs" (
	"video_id" text PRIMARY KEY NOT NULL,
	"folder_id" text NOT NULL,
	"asset_id" text NOT NULL,
	"index_version" bigint NOT NULL,
	"generation" bigint NOT NULL,
	"status" text NOT NULL,
	"shots_status" text NOT NULL,
	"frames_status" text NOT NULL,
	"transcript_status" text NOT NULL,
	"shot_count" bigint DEFAULT 0 NOT NULL,
	"frame_count" bigint DEFAULT 0 NOT NULL,
	"chunk_count" bigint DEFAULT 0 NOT NULL,
	"request_shots" boolean DEFAULT false NOT NULL,
	"error" text,
	"lease_until" bigint,
	"next_wake_at" bigint,
	"queued_at" bigint NOT NULL,
	"started_at" bigint,
	"completed_at" bigint,
	"updated_at" bigint NOT NULL
);

CREATE TABLE metadata_fields (
 "id" TEXT PRIMARY KEY,
 "team_id" TEXT NOT NULL,
 "name" TEXT NOT NULL ,
 "type" TEXT NOT NULL,
 "options" jsonb NOT NULL,
 UNIQUE(team_id, name)
);

CREATE TABLE "notification_settings" (
	"user_id" text PRIMARY KEY NOT NULL,
	"desktop" boolean DEFAULT true NOT NULL,
	"types" jsonb NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"type" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"team_id" text NOT NULL,
	"project_id" text,
	"video_id" text,
	"comment_id" text,
	"actor_user_id" text,
	"actor_key_id" text,
	"event_id" bigint,
	"data" jsonb NOT NULL,
	"created_at" bigint NOT NULL,
	"read_at" bigint
);

CREATE TABLE "projects" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"parent_id" text,
	"name" text NOT NULL,
	"description" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "proxy_renditions" (
	"video_id" text PRIMARY KEY NOT NULL,
	"mux_asset_id" text NOT NULL,
	"resolution" text NOT NULL,
	"status" text NOT NULL,
	"rendition_name" text,
	"size_bytes" bigint,
	"width" bigint,
	"height" bigint,
	"error" text,
	"requested_by_user_id" text,
	"requested_by_key_id" text,
	"requested_at" bigint NOT NULL,
	"last_polled_at" bigint,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "qc_profiles" (
	"team_id" text PRIMARY KEY NOT NULL,
	"profile" jsonb NOT NULL,
	"updated_at" bigint NOT NULL,
	"updated_by_user_id" text
);

CREATE TABLE "qc_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"video_id" text NOT NULL,
	"role" text NOT NULL,
	"file_key" text NOT NULL,
	"trigger" text NOT NULL,
	"status" text NOT NULL,
	"token" text,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"summary" text,
	"count_pass" bigint,
	"count_warn" bigint,
	"count_fail" bigint,
	"failing" jsonb,
	"warning" jsonb,
	"latest" boolean DEFAULT false NOT NULL,
	"profile_kind" text,
	"loudness_preset" text,
	"duration_seconds" double precision,
	"checks" jsonb,
	"measurements" jsonb,
	"profile" jsonb,
	"ffmpeg_version" text,
	"error" text,
	"requested_by_user_id" text,
	"requested_by_key_id" text,
	"created_at" bigint NOT NULL,
	"started_at" bigint,
	"completed_at" bigint
);

CREATE TABLE "selects" (
	"id" text PRIMARY KEY NOT NULL,
	"video_id" text NOT NULL,
	"start_seconds" double precision NOT NULL,
	"end_seconds" double precision NOT NULL,
	"name" text NOT NULL,
	"note" text,
	"tags" jsonb NOT NULL,
	"color" text,
	"created_by_id" text NOT NULL,
	"created_by_key_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" bigint NOT NULL,
	"token" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL
);

CREATE TABLE "setup_claims" (
	"id" bigint PRIMARY KEY NOT NULL CHECK ("id" = 1),
	"claim_id" text NOT NULL,
	"email" text NOT NULL,
	"claimed_at" bigint NOT NULL
);

CREATE TABLE "shot_tags" (
	"shot_id" text NOT NULL,
	"video_id" text NOT NULL,
	"kind" text NOT NULL,
	"tag" text NOT NULL,
	"tag_key" text NOT NULL,
	"score" double precision,
	"created_at" bigint NOT NULL,
	PRIMARY KEY("shot_id", "kind", "tag_key")
);

CREATE TABLE "storage_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"video_id" text NOT NULL,
	"role" text NOT NULL,
	"status" text NOT NULL,
	"key" text NOT NULL,
	"target_class" text,
	"bytes_total" bigint,
	"bytes_done" bigint DEFAULT 0 NOT NULL,
	"state" jsonb,
	"result" jsonb,
	"error" text,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"requested_by_user_id" text,
	"requested_by_key_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"finished_at" bigint
);

CREATE TABLE "storage_policies" (
	"team_id" text PRIMARY KEY NOT NULL,
	"policy" jsonb NOT NULL,
	"updated_at" bigint NOT NULL,
	"updated_by_user_id" text,
	"applied_at" bigint
);

CREATE TABLE "stringout_items" (
	"stringout_id" text NOT NULL,
	"position" bigint NOT NULL,
	"select_id" text NOT NULL,
	"note" text,
	PRIMARY KEY("stringout_id", "position")
);

CREATE TABLE "stringouts" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"project_id" text,
	"name" text NOT NULL,
	"description" text,
	"created_by_id" text NOT NULL,
	"created_by_key_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "teams" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"created_at" bigint NOT NULL
, "updated_at" bigint);

CREATE TABLE "transcript_chunks" (
	"video_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"idx" bigint NOT NULL,
	"start_seconds" double precision NOT NULL,
	"end_seconds" double precision NOT NULL,
	"text" text NOT NULL,
	"vector_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	PRIMARY KEY("video_id", "generation", "idx")
);

CREATE TABLE transcript_edits (
 "video_id" TEXT PRIMARY KEY,
 "revision" TEXT NOT NULL,
 "language" TEXT,
 "cues" jsonb NOT NULL
);

CREATE TABLE "transcript_segments" (
	"video_id" text NOT NULL,
	"asset_id" text NOT NULL,
	"idx" bigint NOT NULL,
	"start_seconds" double precision NOT NULL,
	"end_seconds" double precision NOT NULL,
	"text" text NOT NULL,
	PRIMARY KEY("video_id", "idx")
);

CREATE TABLE trash_items (
 "id" TEXT PRIMARY KEY,
 "team_id" TEXT NOT NULL,
 "root_id" TEXT NOT NULL UNIQUE,
 "kind" TEXT NOT NULL,
 "name" TEXT NOT NULL,
 "deleted_by" TEXT NOT NULL,
 "deleted_at" bigint NOT NULL,
 "expires_at" bigint NOT NULL,
 "purging" boolean NOT NULL DEFAULT false
);

CREATE TABLE trash_rows (
 "batch" TEXT NOT NULL,
 "entity" TEXT NOT NULL,
 "payload" jsonb NOT NULL
);

CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"avatar_url" text,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" bigint NOT NULL
, "removed_at" bigint, "email_verified" boolean DEFAULT false NOT NULL, "updated_at" bigint);

CREATE TABLE "verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "video_files" (
	"video_id" text NOT NULL,
	"role" text NOT NULL,
	"status" text NOT NULL,
	"key" text,
	"filename" text,
	"content_type" text,
	"size_bytes" bigint,
	"upload_id" text,
	"part_size_bytes" bigint,
	"part_count" bigint,
	"uploaded_parts" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL, "width" bigint, "height" bigint, "method" text, "uploaded_bytes" bigint, "sha256" text, "import_url" text, "error" text, "storage_class" text DEFAULT 'Standard' NOT NULL, "storage_class_checked_at" bigint, "sha256_verified_at" bigint, "sha256_verify_result" text, "sha256_actual" text, "camera" jsonb,
	PRIMARY KEY("video_id", "role")
);

CREATE TABLE "video_frames" (
	"video_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"asset_id" text NOT NULL,
	"seconds" double precision NOT NULL,
	"shot_id" text,
	"r2_key" text NOT NULL,
	"vector_id" text NOT NULL,
	"tags" jsonb NOT NULL,
	"created_at" bigint NOT NULL,
	PRIMARY KEY("video_id", "generation", "seconds")
);

CREATE TABLE "video_links" (
	"cut_id" text NOT NULL,
	"raw_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	PRIMARY KEY("cut_id", "raw_id")
);

CREATE TABLE "video_shots" (
	"id" text PRIMARY KEY NOT NULL,
	"video_id" text NOT NULL,
	"asset_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"idx" bigint NOT NULL,
	"start_seconds" double precision NOT NULL,
	"end_seconds" double precision NOT NULL,
	"preview_url" text,
	"preview_expires_at" bigint,
	"frame_seconds" double precision,
	"vector_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE "video_views" (
	"video_id" text NOT NULL,
	"user_id" text NOT NULL,
	"ranges" jsonb NOT NULL,
	"watched_seconds" double precision DEFAULT 0 NOT NULL,
	"last_position_seconds" double precision DEFAULT 0 NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"first_seen_at" bigint NOT NULL,
	"last_seen_at" bigint NOT NULL,
	"last_key_id" text,
	PRIMARY KEY("video_id", "user_id")
);

CREATE TABLE "videos" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"status" text NOT NULL,
	"workflow_status" text DEFAULT 'review' NOT NULL,
	"resolution_tier" text NOT NULL,
	"version_stack_id" text NOT NULL,
	"version_number" bigint NOT NULL,
	"superseded_by_id" text,
	"duration_seconds" double precision,
	"width" bigint,
	"height" bigint,
	"frame_rate" double precision,
	"codec" text,
	"mux_asset_id" text,
	"mux_playback_id" text,
	"mux_input_role" text,
	"pending_mux_asset_id" text,
	"pending_resolution_tier" text,
	"mux_last_polled_at" bigint,
	"error_message" text,
	"uploaded_by_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
, "variant" text, "picked" boolean DEFAULT false NOT NULL, "thumbnail_time_seconds" double precision, "metadata" jsonb);

CREATE TABLE "webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"webhook_id" text NOT NULL,
	"event_id" bigint NOT NULL,
	"event_type" text NOT NULL,
	"attempt" bigint NOT NULL,
	"status" bigint,
	"error" text,
	"duration_ms" bigint,
	"created_at" bigint NOT NULL,
	"next_attempt_at" bigint
, "test" boolean DEFAULT false NOT NULL);

CREATE TABLE "webhooks" (
	"id" text PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"secret" text NOT NULL,
	"event_types" jsonb,
	"folder_ids" jsonb,
	"owner_user_id" text NOT NULL,
	"created_by_key_id" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"disabled_reason" text,
	"failing_since" bigint,
	"created_at" bigint NOT NULL,
	"last_delivery_at" bigint,
	"last_delivery_status" bigint
);

CREATE INDEX "accounts_user_idx" ON "accounts" ("user_id");

CREATE UNIQUE INDEX "apikeys_key_idx" ON "apikeys" ("key");

CREATE INDEX "apikeys_reference_idx" ON "apikeys" ("reference_id");

CREATE INDEX "audit_log_created_idx" ON "audit_log" ("created_at");

CREATE INDEX "audit_log_key_idx" ON "audit_log" ("key_id","id");

CREATE INDEX "audit_log_user_idx" ON "audit_log" ("user_id","id");

CREATE INDEX "clips_mux_asset_idx" ON "clips" ("mux_asset_id");

CREATE INDEX "clips_status_idx" ON "clips" ("status","last_polled_at");

CREATE INDEX "clips_video_idx" ON "clips" ("video_id","created_at");

CREATE INDEX "collection_videos_order_idx" ON "collection_videos" ("collection_id","position");

CREATE INDEX "collection_videos_video_idx" ON "collection_videos" ("video_id");

CREATE INDEX "collections_created_idx" ON "collections" ("created_at");

CREATE INDEX "collections_team_idx" ON "collections" ("team_id","project_id");

CREATE INDEX "comment_attachments_comment_idx" ON "comment_attachments" ("comment_id","position");

CREATE INDEX "comment_attachments_status_idx" ON "comment_attachments" ("status","updated_at");

CREATE INDEX "comment_attachments_video_idx" ON "comment_attachments" ("video_id","created_at");

CREATE INDEX "comment_mentions_user_idx" ON "comment_mentions" ("user_id","created_at");

CREATE INDEX "comments_created_idx" ON "comments" ("created_at");

CREATE INDEX "comments_parent_idx" ON "comments" ("parent_id");

CREATE INDEX "comments_video_idx" ON "comments" ("video_id","timestamp_seconds");

CREATE INDEX "events_created_idx" ON "events" ("created_at");

CREATE INDEX "events_team_idx" ON "events" ("team_id","id");

CREATE INDEX "idempotency_created_idx" ON "idempotency_keys" ("created_at");

CREATE INDEX "invites_pending_idx" ON "invites" ("accepted_at", "revoked_at", "expires_at");

CREATE UNIQUE INDEX "invites_token_hash_idx" ON "invites" ("token_hash");

CREATE INDEX "media_index_runs_status_idx" ON "media_index_runs" ("status");

CREATE INDEX "media_index_runs_version_idx" ON "media_index_runs" ("index_version");

CREATE INDEX "notifications_comment_idx" ON "notifications" ("comment_id");

CREATE UNIQUE INDEX "notifications_dedupe_idx" ON "notifications" ("user_id","dedupe_key");

CREATE INDEX "notifications_user_idx" ON "notifications" ("user_id","created_at");

CREATE INDEX "projects_team_parent_idx" ON "projects" ("team_id","parent_id");

CREATE INDEX "proxy_renditions_status_idx" ON "proxy_renditions" ("status","last_polled_at");

CREATE INDEX "qc_runs_latest_idx" ON "qc_runs" ("latest","summary","completed_at");

CREATE INDEX "qc_runs_status_idx" ON "qc_runs" ("status","created_at");

CREATE INDEX "qc_runs_video_idx" ON "qc_runs" ("video_id","created_at");

CREATE INDEX "selects_created_idx" ON "selects" ("created_at");

CREATE INDEX "selects_creator_idx" ON "selects" ("created_by_id");

CREATE INDEX "selects_video_idx" ON "selects" ("video_id","start_seconds");

CREATE UNIQUE INDEX "sessions_token_idx" ON "sessions" ("token");

CREATE INDEX "sessions_user_idx" ON "sessions" ("user_id");

CREATE INDEX "shot_tags_key_idx" ON "shot_tags" ("tag_key");

CREATE INDEX "shot_tags_video_idx" ON "shot_tags" ("video_id");

CREATE INDEX "storage_jobs_file_idx" ON "storage_jobs" ("video_id","role","status");

CREATE INDEX "storage_jobs_status_idx" ON "storage_jobs" ("status","updated_at");

CREATE INDEX "stringout_items_select_idx" ON "stringout_items" ("select_id");

CREATE INDEX "stringouts_created_idx" ON "stringouts" ("created_at");

CREATE INDEX "stringouts_team_idx" ON "stringouts" ("team_id","project_id");

CREATE UNIQUE INDEX "teams_slug_idx" ON "teams" ("slug");

CREATE UNIQUE INDEX "transcript_chunks_vector_idx" ON "transcript_chunks" ("vector_id");

CREATE INDEX trash_batch ON trash_rows(batch,entity);

CREATE INDEX trash_expiry ON trash_items(expires_at);

CREATE INDEX trash_video ON trash_rows((payload->>'id')) WHERE entity='videos';

CREATE UNIQUE INDEX "users_email_idx" ON "users" ("email");

CREATE INDEX "verifications_identifier_idx" ON "verifications" ("identifier");

CREATE INDEX "video_files_class_check_idx" ON "video_files" ("status", "storage_class_checked_at");

CREATE INDEX "video_files_sha256_idx" ON "video_files" ("sha256") WHERE "sha256" IS NOT NULL;

CREATE INDEX "video_files_status_idx" ON "video_files" ("status","updated_at");

CREATE INDEX "video_files_upload_idx" ON "video_files" ("upload_id");

CREATE UNIQUE INDEX "video_frames_vector_idx" ON "video_frames" ("vector_id");

CREATE INDEX "video_links_raw_idx" ON "video_links" ("raw_id");

CREATE INDEX "video_shots_vector_idx" ON "video_shots" ("vector_id");

CREATE UNIQUE INDEX "video_shots_video_idx" ON "video_shots" ("video_id","asset_id","idx");

CREATE INDEX "video_views_user_idx" ON "video_views" ("user_id","last_seen_at");

CREATE INDEX "videos_mux_asset_idx" ON "videos" ("mux_asset_id");

CREATE INDEX "videos_pending_mux_asset_idx" ON "videos" ("pending_mux_asset_id");

CREATE INDEX "videos_project_idx" ON "videos" ("project_id","superseded_by_id");

CREATE INDEX "videos_stack_idx" ON "videos" ("version_stack_id","version_number");

CREATE UNIQUE INDEX "videos_stack_version_variant_idx" ON "videos" ("version_stack_id","version_number",coalesce("variant", ''));

CREATE INDEX "videos_status_idx" ON "videos" ("status","mux_last_polled_at");

CREATE INDEX "videos_updated_idx" ON "videos" ("updated_at");

CREATE INDEX "webhook_deliveries_webhook_idx" ON "webhook_deliveries" ("webhook_id","created_at");

CREATE INDEX "webhooks_owner_idx" ON "webhooks" ("owner_user_id");

CREATE UNIQUE INDEX metadata_fields_name_ci ON metadata_fields(team_id, lower(name));
