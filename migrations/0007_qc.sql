CREATE TABLE `qc_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`role` text NOT NULL,
	`file_key` text NOT NULL,
	`trigger` text NOT NULL,
	`status` text NOT NULL,
	`token` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`summary` text,
	`count_pass` integer,
	`count_warn` integer,
	`count_fail` integer,
	`failing` text,
	`warning` text,
	`latest` integer DEFAULT false NOT NULL,
	`profile_kind` text,
	`loudness_preset` text,
	`duration_seconds` real,
	`checks` text,
	`measurements` text,
	`profile` text,
	`ffmpeg_version` text,
	`error` text,
	`requested_by_user_id` text,
	`requested_by_key_id` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`completed_at` integer
);
--> statement-breakpoint
CREATE INDEX `qc_runs_video_idx` ON `qc_runs` (`video_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `qc_runs_latest_idx` ON `qc_runs` (`latest`,`summary`,`completed_at`);--> statement-breakpoint
CREATE INDEX `qc_runs_status_idx` ON `qc_runs` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `qc_profiles` (
	`team_id` text PRIMARY KEY NOT NULL,
	`profile` text NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by_user_id` text
);
