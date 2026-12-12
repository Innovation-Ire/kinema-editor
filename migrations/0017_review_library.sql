-- One batch per delete, one snapshot per source row. Keep large folders
-- out of the Worker heap and below D1's per-row limit.
CREATE TABLE trash_items (
 id TEXT PRIMARY KEY,
 team_id TEXT NOT NULL,
 root_id TEXT NOT NULL UNIQUE,
 kind TEXT NOT NULL,
 name TEXT NOT NULL,
 deleted_by TEXT NOT NULL,
 deleted_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 purging INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX trash_expiry ON trash_items(expires_at);
CREATE TABLE trash_rows (
 batch TEXT NOT NULL,
 entity TEXT NOT NULL,
 payload TEXT NOT NULL
);
CREATE INDEX trash_batch ON trash_rows(batch,entity);
CREATE INDEX trash_video ON trash_rows(json_extract(payload,'$.id')) WHERE entity='videos';

CREATE TABLE transcript_edits (
 video_id TEXT PRIMARY KEY,
 revision TEXT NOT NULL,
 language TEXT,
 cues TEXT NOT NULL
);
CREATE TABLE metadata_fields (
 id TEXT PRIMARY KEY,
 team_id TEXT NOT NULL,
 name TEXT NOT NULL COLLATE NOCASE,
 type TEXT NOT NULL,
 options TEXT NOT NULL,
 UNIQUE(team_id, name)
);
ALTER TABLE videos ADD COLUMN metadata TEXT;
