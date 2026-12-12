CREATE TABLE `selects` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`start_seconds` real NOT NULL,
	`end_seconds` real NOT NULL,
	`name` text NOT NULL,
	`note` text,
	`tags` text NOT NULL,
	`color` text,
	`created_by_id` text NOT NULL,
	`created_by_key_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `selects_video_idx` ON `selects` (`video_id`,`start_seconds`);--> statement-breakpoint
CREATE INDEX `selects_created_idx` ON `selects` (`created_at`);--> statement-breakpoint
CREATE INDEX `selects_creator_idx` ON `selects` (`created_by_id`);--> statement-breakpoint
CREATE TABLE `stringouts` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`description` text,
	`created_by_id` text NOT NULL,
	`created_by_key_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `stringouts_team_idx` ON `stringouts` (`team_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `stringouts_created_idx` ON `stringouts` (`created_at`);--> statement-breakpoint
CREATE TABLE `stringout_items` (
	`stringout_id` text NOT NULL,
	`position` integer NOT NULL,
	`select_id` text NOT NULL,
	`note` text,
	PRIMARY KEY(`stringout_id`, `position`)
);
--> statement-breakpoint
CREATE INDEX `stringout_items_select_idx` ON `stringout_items` (`select_id`);--> statement-breakpoint
CREATE TABLE `collections` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`project_id` text,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`filter` text,
	`created_by_id` text NOT NULL,
	`created_by_key_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `collections_team_idx` ON `collections` (`team_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `collections_created_idx` ON `collections` (`created_at`);--> statement-breakpoint
CREATE TABLE `collection_videos` (
	`collection_id` text NOT NULL,
	`video_id` text NOT NULL,
	`position` integer NOT NULL,
	`added_at` integer NOT NULL,
	PRIMARY KEY(`collection_id`, `video_id`)
);
--> statement-breakpoint
CREATE INDEX `collection_videos_order_idx` ON `collection_videos` (`collection_id`,`position`);--> statement-breakpoint
CREATE INDEX `collection_videos_video_idx` ON `collection_videos` (`video_id`);
