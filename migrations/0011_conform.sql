-- Conform: review renditions requested as offline-edit proxies (a static MP4
-- on the video's Mux asset), one row per video. Additive only.
CREATE TABLE `proxy_renditions` (
	`video_id` text PRIMARY KEY NOT NULL,
	`mux_asset_id` text NOT NULL,
	`resolution` text NOT NULL,
	`status` text NOT NULL,
	`rendition_name` text,
	`size_bytes` integer,
	`width` integer,
	`height` integer,
	`error` text,
	`requested_by_user_id` text,
	`requested_by_key_id` text,
	`requested_at` integer NOT NULL,
	`last_polled_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `proxy_renditions_status_idx` ON `proxy_renditions` (`status`,`last_polled_at`);
