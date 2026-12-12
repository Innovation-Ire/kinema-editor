-- API keys move to Better Auth's api-key plugin (@better-auth/api-key), in
-- both sign-in modes (worker/api/key-store.ts). `apikeys` is the plugin's
-- `apikey` model: field names as snake_case columns, dates as epoch ms,
-- permissions and metadata as JSON text. Additive only: `api_keys` stays,
-- read-only, until a later migration drops it.

CREATE TABLE `apikeys` (
	`id` text PRIMARY KEY NOT NULL,
	`config_id` text DEFAULT 'default' NOT NULL,
	`name` text,
	`start` text,
	`reference_id` text NOT NULL,
	`prefix` text,
	`key` text NOT NULL,
	`refill_interval` integer,
	`refill_amount` integer,
	`last_refill_at` integer,
	`enabled` integer DEFAULT 1 NOT NULL,
	`rate_limit_enabled` integer DEFAULT 1 NOT NULL,
	`rate_limit_time_window` integer,
	`rate_limit_max` integer,
	`request_count` integer DEFAULT 0 NOT NULL,
	`remaining` integer,
	`last_request` integer,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`permissions` text,
	`metadata` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `apikeys_key_idx` ON `apikeys` (`key`);
--> statement-breakpoint
CREATE INDEX `apikeys_reference_idx` ON `apikeys` (`reference_id`);
--> statement-breakpoint
-- Carry over every key that hasn't expired (revoked ones too, disabled, so
-- their names and history stay), keeping ids so audit rows, events,
-- comments and selects that name a key still resolve.
--
-- Old secrets keep working. An old key `knm_<id>_<secret>` stored
-- SHA-256(secret) as hex; the plugin looks a key up by SHA-256 of what it is
-- handed, as unpadded base64url. So `key` here is the same digest re-encoded
-- from hex to base64url (the CTEs below: 10 groups of 3 bytes and a final 2),
-- and Kinema hands the plugin only the <secret> part of an old-format token
-- (worker/api/key-store.ts, verifyKey).
--
-- Scopes ("videos:read") become plugin permissions ({"videos":["read"]});
-- Kinema's own limits, the creating key and when it was revoked go in
-- metadata. Per-key rate limiting stays on the API_KEY_LIMITER binding, so the
-- plugin's own limiter is off for these rows.
INSERT INTO `apikeys` (
	`id`, `config_id`, `name`, `start`, `reference_id`, `prefix`, `key`,
	`enabled`, `rate_limit_enabled`, `request_count`, `last_request`,
	`expires_at`, `created_at`, `updated_at`, `permissions`, `metadata`
)
WITH RECURSIVE
	legacy AS (
		SELECT * FROM `api_keys`
		WHERE length(`secret_hash`) = 64
			AND lower(`secret_hash`) NOT GLOB '*[^0-9a-f]*'
			AND (`expires_at` IS NULL OR `expires_at` > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
			AND `id` NOT IN (SELECT `id` FROM `apikeys`)
	),
	grp(g) AS (SELECT 0 UNION ALL SELECT g + 1 FROM grp WHERE g < 10),
	val(id, g, n, bytes) AS (
		SELECT legacy.id, grp.g,
			(instr('0123456789abcdef', substr(lower(legacy.secret_hash), grp.g * 6 + 1, 1)) - 1) * 1048576 +
			(instr('0123456789abcdef', substr(lower(legacy.secret_hash), grp.g * 6 + 2, 1)) - 1) * 65536 +
			(instr('0123456789abcdef', substr(lower(legacy.secret_hash), grp.g * 6 + 3, 1)) - 1) * 4096 +
			(instr('0123456789abcdef', substr(lower(legacy.secret_hash), grp.g * 6 + 4, 1)) - 1) * 256 +
			CASE WHEN grp.g < 10 THEN
				(instr('0123456789abcdef', substr(lower(legacy.secret_hash), grp.g * 6 + 5, 1)) - 1) * 16 +
				(instr('0123456789abcdef', substr(lower(legacy.secret_hash), grp.g * 6 + 6, 1)) - 1)
			ELSE 0 END,
			CASE WHEN grp.g < 10 THEN 3 ELSE 2 END
		FROM legacy, grp
	),
	chunk(id, g, c) AS (
		SELECT id, g,
			substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', (n >> 18) + 1, 1) ||
			substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', ((n >> 12) & 63) + 1, 1) ||
			substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', ((n >> 6) & 63) + 1, 1) ||
			CASE WHEN bytes = 3
				THEN substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', (n & 63) + 1, 1)
				ELSE '' END
		FROM val
	),
	encoded(id, g, digest) AS (
		SELECT id, 0, c FROM chunk WHERE g = 0
		UNION ALL
		SELECT encoded.id, encoded.g + 1, encoded.digest || chunk.c
		FROM encoded JOIN chunk ON chunk.id = encoded.id AND chunk.g = encoded.g + 1
	)
SELECT
	legacy.id,
	'default',
	legacy.name,
	legacy.hint,
	legacy.user_id,
	'knm_',
	encoded.digest,
	CASE WHEN legacy.revoked_at IS NULL THEN 1 ELSE 0 END,
	0,
	0,
	legacy.last_used_at,
	legacy.expires_at,
	legacy.created_at,
	coalesce(legacy.revoked_at, legacy.last_used_at, legacy.created_at),
	(
		SELECT json_group_object(area, json(verbs)) FROM (
			SELECT substr(s.value, 1, instr(s.value, ':') - 1) AS area,
				json_group_array(substr(s.value, instr(s.value, ':') + 1)) AS verbs
			FROM json_each(legacy.scopes) AS s
			WHERE instr(s.value, ':') > 0
			GROUP BY area
		)
	),
	json_object(
		'createdByKeyId', legacy.created_by_key_id,
		'folderIds', json(legacy.folder_ids),
		'videoKinds', json(legacy.video_kinds),
		'allowedIps', json(legacy.allowed_ips),
		'rateLimitPerMinute', legacy.rate_limit_per_minute,
		'revokedAt', legacy.revoked_at
	)
FROM legacy JOIN encoded ON encoded.id = legacy.id AND encoded.g = 10;
