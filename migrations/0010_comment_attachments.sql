-- Comment attachments: images, PDFs and short reference clips on a comment.
-- One new table; nothing existing changes. Rows start `uploading` with no
-- comment (comment_id null), become `ready` on complete, and are linked to a
-- comment when it is posted (or attached to an existing one by its author).
CREATE TABLE `comment_attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`comment_id` text,
	`uploader_id` text NOT NULL,
	`uploader_key_id` text,
	`status` text NOT NULL,
	`kind` text NOT NULL,
	`filename` text NOT NULL,
	`content_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`width` integer,
	`height` integer,
	`duration_seconds` real,
	`key` text NOT NULL,
	`upload_id` text,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer
);
--> statement-breakpoint
CREATE INDEX `comment_attachments_comment_idx` ON `comment_attachments` (`comment_id`,`position`);--> statement-breakpoint
CREATE INDEX `comment_attachments_video_idx` ON `comment_attachments` (`video_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `comment_attachments_status_idx` ON `comment_attachments` (`status`,`updated_at`);
