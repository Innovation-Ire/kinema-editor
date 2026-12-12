-- Seen-by, reactions, mentions and the notifications inbox
-- (worker/db/schema/social.ts). Additive only: new tables and indexes.
CREATE TABLE `video_views` (
	`video_id` text NOT NULL,
	`user_id` text NOT NULL,
	`ranges` text NOT NULL,
	`watched_seconds` real DEFAULT 0 NOT NULL,
	`last_position_seconds` real DEFAULT 0 NOT NULL,
	`completed` integer DEFAULT false NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`last_key_id` text,
	PRIMARY KEY(`video_id`, `user_id`)
);
--> statement-breakpoint
CREATE INDEX `video_views_user_idx` ON `video_views` (`user_id`,`last_seen_at`);--> statement-breakpoint
CREATE TABLE `comment_reactions` (
	`comment_id` text NOT NULL,
	`user_id` text NOT NULL,
	`emoji` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`comment_id`, `user_id`, `emoji`)
);
--> statement-breakpoint
CREATE TABLE `comment_mentions` (
	`comment_id` text NOT NULL,
	`user_id` text NOT NULL,
	`position` integer NOT NULL,
	`text_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`comment_id`, `user_id`)
);
--> statement-breakpoint
CREATE INDEX `comment_mentions_user_idx` ON `comment_mentions` (`user_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`type` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`team_id` text NOT NULL,
	`project_id` text,
	`video_id` text,
	`comment_id` text,
	`actor_user_id` text,
	`actor_key_id` text,
	`event_id` integer,
	`data` text NOT NULL,
	`created_at` integer NOT NULL,
	`read_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notifications_dedupe_idx` ON `notifications` (`user_id`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `notifications_user_idx` ON `notifications` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `notifications_comment_idx` ON `notifications` (`comment_id`);--> statement-breakpoint
CREATE TABLE `notification_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`desktop` integer DEFAULT true NOT NULL,
	`types` text NOT NULL,
	`updated_at` integer NOT NULL
);
