CREATE TABLE `transcript_segments` (
	`video_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`idx` integer NOT NULL,
	`start_seconds` real NOT NULL,
	`end_seconds` real NOT NULL,
	`text` text NOT NULL,
	PRIMARY KEY(`video_id`, `idx`)
);
--> statement-breakpoint
ALTER TABLE `audit_log` ADD `request_id` text;--> statement-breakpoint
ALTER TABLE `comments` ADD `author_key_id` text;--> statement-breakpoint
ALTER TABLE `comments` ADD `range_start` real;--> statement-breakpoint
ALTER TABLE `comments` ADD `range_end` real;--> statement-breakpoint
ALTER TABLE `comments` ADD `annotation` text;--> statement-breakpoint
CREATE INDEX `comments_created_idx` ON `comments` (`created_at`);--> statement-breakpoint
ALTER TABLE `teams` ADD `updated_at` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `removed_at` integer;--> statement-breakpoint
ALTER TABLE `video_files` ADD `method` text;--> statement-breakpoint
ALTER TABLE `video_files` ADD `uploaded_bytes` integer;--> statement-breakpoint
ALTER TABLE `video_files` ADD `sha256` text;--> statement-breakpoint
ALTER TABLE `video_files` ADD `import_url` text;--> statement-breakpoint
ALTER TABLE `video_files` ADD `error` text;--> statement-breakpoint
CREATE INDEX `video_files_upload_idx` ON `video_files` (`upload_id`);--> statement-breakpoint
ALTER TABLE `videos` ADD `variant` text;--> statement-breakpoint
ALTER TABLE `videos` ADD `picked` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `videos` ADD `thumbnail_time_seconds` real;--> statement-breakpoint
CREATE INDEX `videos_updated_idx` ON `videos` (`updated_at`);--> statement-breakpoint
-- Preflight for the unique index below, total over existing rows: if two
-- unlabelled videos ever share a stack and version number, every one but the
-- oldest becomes a named variant of that version ("Alt <id prefix>"). Version
-- numbers are kept. A no-op when there are no duplicates (the expected case).
UPDATE `videos` SET `variant` = 'Alt ' || substr(`id`, 1, 8)
WHERE `variant` IS NULL AND EXISTS (
	SELECT 1 FROM `videos` AS `o`
	WHERE `o`.`version_stack_id` = `videos`.`version_stack_id`
		AND `o`.`version_number` = `videos`.`version_number`
		AND `o`.`variant` IS NULL
		AND (`o`.`created_at` < `videos`.`created_at` OR (`o`.`created_at` = `videos`.`created_at` AND `o`.`id` < `videos`.`id`))
);--> statement-breakpoint
CREATE UNIQUE INDEX `videos_stack_version_variant_idx` ON `videos` (`version_stack_id`,`version_number`,coalesce(`variant`, ''));--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `test` integer DEFAULT false NOT NULL;