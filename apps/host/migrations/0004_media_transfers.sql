-- Resumable media-service transfers have no browser-owned filesystem path.
CREATE TABLE host_media_transfers (
 id text PRIMARY KEY,
 project_id text NOT NULL REFERENCES projects(id),
 filename text NOT NULL,
 content_type text NOT NULL,
 size_bytes bigint NOT NULL CHECK(size_bytes >= 0),
 checksum text NOT NULL CHECK(checksum ~ '^[a-f0-9]{64}$'),
 committed_offset bigint NOT NULL DEFAULT 0 CHECK(committed_offset >= 0 AND committed_offset <= size_bytes),
 expires_at bigint NOT NULL CHECK(expires_at >= 0),
 media_id text,
 FOREIGN KEY(project_id,media_id) REFERENCES host_media(project_id,id),
 CHECK(media_id IS NULL OR committed_offset=size_bytes)
);
CREATE INDEX host_media_transfers_expiry ON host_media_transfers(expires_at);
CREATE TABLE host_media_transcripts (
 media_id text PRIMARY KEY REFERENCES host_media(id),
 cues jsonb NOT NULL CHECK(jsonb_typeof(cues)='array'),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
