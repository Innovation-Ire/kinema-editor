CREATE TABLE `comments` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`parent_id` text,
	`author_id` text NOT NULL,
	`text` text NOT NULL,
	`timestamp_seconds` real NOT NULL,
	`resolved` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `comments_video_idx` ON `comments` (`video_id`,`timestamp_seconds`);--> statement-breakpoint
CREATE INDEX `comments_parent_idx` ON `comments` (`parent_id`);--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`parent_id` text,
	`name` text NOT NULL,
	`description` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `projects_team_parent_idx` ON `projects` (`team_id`,`parent_id`);--> statement-breakpoint
CREATE TABLE `teams` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `teams_slug_idx` ON `teams` (`slug`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`name` text NOT NULL,
	`avatar_url` text,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_idx` ON `users` (`email`);--> statement-breakpoint
CREATE TABLE `video_files` (
	`video_id` text NOT NULL,
	`role` text NOT NULL,
	`status` text NOT NULL,
	`key` text,
	`filename` text,
	`content_type` text,
	`size_bytes` integer,
	`upload_id` text,
	`part_size_bytes` integer,
	`part_count` integer,
	`uploaded_parts` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`video_id`, `role`)
);
--> statement-breakpoint
CREATE INDEX `video_files_status_idx` ON `video_files` (`status`,`updated_at`);--> statement-breakpoint
CREATE TABLE `video_links` (
	`cut_id` text NOT NULL,
	`raw_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`cut_id`, `raw_id`)
);
--> statement-breakpoint
CREATE INDEX `video_links_raw_idx` ON `video_links` (`raw_id`);--> statement-breakpoint
CREATE TABLE `videos` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`status` text NOT NULL,
	`workflow_status` text DEFAULT 'review' NOT NULL,
	`resolution_tier` text NOT NULL,
	`version_stack_id` text NOT NULL,
	`version_number` integer NOT NULL,
	`superseded_by_id` text,
	`duration_seconds` real,
	`width` integer,
	`height` integer,
	`frame_rate` real,
	`codec` text,
	`mux_asset_id` text,
	`mux_playback_id` text,
	`mux_input_role` text,
	`pending_mux_asset_id` text,
	`pending_resolution_tier` text,
	`mux_last_polled_at` integer,
	`error_message` text,
	`uploaded_by_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `videos_project_idx` ON `videos` (`project_id`,`superseded_by_id`);--> statement-breakpoint
CREATE INDEX `videos_stack_idx` ON `videos` (`version_stack_id`,`version_number`);--> statement-breakpoint
CREATE INDEX `videos_mux_asset_idx` ON `videos` (`mux_asset_id`);--> statement-breakpoint
CREATE INDEX `videos_pending_mux_asset_idx` ON `videos` (`pending_mux_asset_id`);--> statement-breakpoint
CREATE INDEX `videos_status_idx` ON `videos` (`status`,`mux_last_polled_at`);