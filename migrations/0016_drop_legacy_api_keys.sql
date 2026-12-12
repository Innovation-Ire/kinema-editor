-- Drop the pre-Better Auth API key table.
--
-- Since 0014 every key lives in Better Auth's `apikeys` (old
-- knm_<id>_<secret> tokens included: their digest was copied over), and the
-- Worker deployed with it neither reads nor writes `api_keys`. One last time,
-- copy any usable key still missing and disable any revoked one (both
-- idempotent, as in 0015), then drop the table. Other tables keep key ids
-- (audit, comments, created-by) as plain text, unchanged: the ids carried over.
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

UPDATE `apikeys`
SET `enabled` = 0,
	`updated_at` = (SELECT `revoked_at` FROM `api_keys` WHERE `api_keys`.`id` = `apikeys`.`id`),
	`metadata` = json_set(coalesce(`metadata`, '{}'), '$.revokedAt',
		(SELECT `revoked_at` FROM `api_keys` WHERE `api_keys`.`id` = `apikeys`.`id`))
WHERE `enabled` = 1
	AND `id` IN (SELECT `id` FROM `api_keys` WHERE `revoked_at` IS NOT NULL);

DROP TABLE `api_keys`;
