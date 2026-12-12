-- Storage area: storage classes, checksum verification and camera metadata on
-- video_files; storage jobs, clips and the lifecycle policy. Additive only.
ALTER TABLE `video_files` ADD `storage_class` text DEFAULT 'Standard' NOT NULL;--> statement-breakpoint
ALTER TABLE `video_files` ADD `storage_class_checked_at` integer;--> statement-breakpoint
ALTER TABLE `video_files` ADD `sha256_verified_at` integer;--> statement-breakpoint
ALTER TABLE `video_files` ADD `sha256_verify_result` text;--> statement-breakpoint
ALTER TABLE `video_files` ADD `sha256_actual` text;--> statement-breakpoint
ALTER TABLE `video_files` ADD `camera` text;--> statement-breakpoint
CREATE INDEX `video_files_class_check_idx` ON `video_files` (`status`, `storage_class_checked_at`);--> statement-breakpoint
CREATE TABLE `storage_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`video_id` text NOT NULL,
	`role` text NOT NULL,
	`status` text NOT NULL,
	`key` text NOT NULL,
	`target_class` text,
	`bytes_total` integer,
	`bytes_done` integer DEFAULT 0 NOT NULL,
	`state` text,
	`result` text,
	`error` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`requested_by_user_id` text,
	`requested_by_key_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `storage_jobs_file_idx` ON `storage_jobs` (`video_id`,`role`,`status`);--> statement-breakpoint
CREATE INDEX `storage_jobs_status_idx` ON `storage_jobs` (`status`,`updated_at`);--> statement-breakpoint
CREATE TABLE `clips` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`source` text NOT NULL,
	`start_seconds` real NOT NULL,
	`end_seconds` real NOT NULL,
	`status` text NOT NULL,
	`mux_asset_id` text,
	`mux_playback_id` text,
	`rendition_name` text,
	`key` text,
	`filename` text,
	`size_bytes` integer,
	`range_hint` text,
	`error` text,
	`last_polled_at` integer,
	`requested_by_user_id` text,
	`requested_by_key_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ready_at` integer
);
--> statement-breakpoint
CREATE INDEX `clips_video_idx` ON `clips` (`video_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `clips_status_idx` ON `clips` (`status`,`last_polled_at`);--> statement-breakpoint
CREATE INDEX `clips_mux_asset_idx` ON `clips` (`mux_asset_id`);--> statement-breakpoint
CREATE TABLE `storage_policies` (
	`team_id` text PRIMARY KEY NOT NULL,
	`policy` text NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by_user_id` text,
	`applied_at` integer
);
