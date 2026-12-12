-- Media index: shots, frames, shot tags, transcript chunks and indexing runs
-- (worker/db/schema/media-index.ts). Additive only: new tables and indexes.
CREATE TABLE `media_index_runs` (
	`video_id` text PRIMARY KEY NOT NULL,
	`folder_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`index_version` integer NOT NULL,
	`generation` integer NOT NULL,
	`status` text NOT NULL,
	`shots_status` text NOT NULL,
	`frames_status` text NOT NULL,
	`transcript_status` text NOT NULL,
	`shot_count` integer DEFAULT 0 NOT NULL,
	`frame_count` integer DEFAULT 0 NOT NULL,
	`chunk_count` integer DEFAULT 0 NOT NULL,
	`request_shots` integer DEFAULT false NOT NULL,
	`error` text,
	`lease_until` integer,
	`next_wake_at` integer,
	`queued_at` integer NOT NULL,
	`started_at` integer,
	`completed_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `media_index_runs_version_idx` ON `media_index_runs` (`index_version`);--> statement-breakpoint
CREATE INDEX `media_index_runs_status_idx` ON `media_index_runs` (`status`);--> statement-breakpoint
CREATE TABLE `video_shots` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`generation` integer NOT NULL,
	`idx` integer NOT NULL,
	`start_seconds` real NOT NULL,
	`end_seconds` real NOT NULL,
	`preview_url` text,
	`preview_expires_at` integer,
	`frame_seconds` real,
	`vector_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `video_shots_video_idx` ON `video_shots` (`video_id`,`asset_id`,`idx`);--> statement-breakpoint
CREATE INDEX `video_shots_vector_idx` ON `video_shots` (`vector_id`);--> statement-breakpoint
CREATE TABLE `shot_tags` (
	`shot_id` text NOT NULL,
	`video_id` text NOT NULL,
	`kind` text NOT NULL,
	`tag` text NOT NULL,
	`tag_key` text NOT NULL,
	`score` real,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`shot_id`, `kind`, `tag_key`)
);
--> statement-breakpoint
CREATE INDEX `shot_tags_key_idx` ON `shot_tags` (`tag_key`);--> statement-breakpoint
CREATE INDEX `shot_tags_video_idx` ON `shot_tags` (`video_id`);--> statement-breakpoint
CREATE TABLE `video_frames` (
	`video_id` text NOT NULL,
	`generation` integer NOT NULL,
	`asset_id` text NOT NULL,
	`seconds` real NOT NULL,
	`shot_id` text,
	`r2_key` text NOT NULL,
	`vector_id` text NOT NULL,
	`tags` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`video_id`, `generation`, `seconds`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `video_frames_vector_idx` ON `video_frames` (`vector_id`);--> statement-breakpoint
CREATE TABLE `transcript_chunks` (
	`video_id` text NOT NULL,
	`generation` integer NOT NULL,
	`idx` integer NOT NULL,
	`start_seconds` real NOT NULL,
	`end_seconds` real NOT NULL,
	`text` text NOT NULL,
	`vector_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`video_id`, `generation`, `idx`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `transcript_chunks_vector_idx` ON `transcript_chunks` (`vector_id`);
