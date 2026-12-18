CREATE TABLE host_legacy_objects (
 key text PRIMARY KEY, blob_id text NOT NULL, size_bytes bigint NOT NULL CHECK(size_bytes>=0),
 sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'), content_type text NOT NULL,
 metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_legacy_uploads (
 id text PRIMARY KEY, key text NOT NULL, size_bytes bigint NOT NULL CHECK(size_bytes>0),
 part_size bigint NOT NULL CHECK(part_size>0), content_type text NOT NULL,
 state text NOT NULL DEFAULT 'uploading' CHECK(state IN ('uploading','complete','aborted')),
 sha256 text, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_legacy_parts (
 upload_id text NOT NULL REFERENCES host_legacy_uploads(id), number integer NOT NULL CHECK(number BETWEEN 1 AND 10000),
 blob_id text NOT NULL, size_bytes bigint NOT NULL CHECK(size_bytes>0), sha256 text NOT NULL,
 PRIMARY KEY(upload_id,number)
);
CREATE TABLE host_legacy_workspaces (id text PRIMARY KEY, root text NOT NULL, name text NOT NULL, folder_id text, folders jsonb NOT NULL DEFAULT '[]', updated_at bigint NOT NULL);
CREATE TABLE host_legacy_watch_files (
 workspace_id text NOT NULL REFERENCES host_legacy_workspaces(id), rel_path text NOT NULL,
 size bigint NOT NULL, mtime_ms double precision NOT NULL, fingerprint text, video_id text,
 kind text NOT NULL, folder text NOT NULL DEFAULT '', stack text, version bigint, variant text,
 missing boolean NOT NULL DEFAULT false, error text, updated_at bigint NOT NULL,
 PRIMARY KEY(workspace_id,rel_path)
);
CREATE INDEX host_legacy_watch_files_video ON host_legacy_watch_files(video_id);
CREATE TABLE host_legacy_watch_videos (
 video_id text PRIMARY KEY, workspace_id text NOT NULL REFERENCES host_legacy_workspaces(id), rel_path text NOT NULL,
 kind text NOT NULL, folder text NOT NULL DEFAULT '', stack text, number bigint, generation bigint NOT NULL DEFAULT 0,
 variant text, fingerprint text NOT NULL, size bigint NOT NULL, mtime_ms double precision NOT NULL,
 uploaded boolean NOT NULL DEFAULT false, retired boolean NOT NULL DEFAULT false, created_at bigint NOT NULL
);
CREATE INDEX host_legacy_watch_stack ON host_legacy_watch_videos(workspace_id,folder,stack);
CREATE TABLE host_legacy_trash (
 id text PRIMARY KEY, root_id text NOT NULL, kind text NOT NULL, name text NOT NULL,
 deleted_by text NOT NULL REFERENCES users(id), deleted_at bigint NOT NULL, expires_at bigint NOT NULL,
 snapshot jsonb NOT NULL
);
CREATE TABLE host_legacy_upload_grants (
 token_hash text PRIMARY KEY, upload_id text NOT NULL REFERENCES host_legacy_uploads(id),
 session_id text NOT NULL REFERENCES host_device_sessions(id), part_number integer NOT NULL,
 expires_at bigint NOT NULL
);
CREATE FUNCTION host_legacy_comment_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM host_legacy_objects WHERE key IN (SELECT key FROM comment_attachments WHERE comment_id=OLD.id);
 UPDATE host_legacy_uploads SET state='aborted' WHERE key IN (SELECT key FROM comment_attachments WHERE comment_id=OLD.id);
 DELETE FROM comment_attachments WHERE comment_id=OLD.id;
 RETURN OLD;
END $$;
CREATE TRIGGER host_legacy_comment_cleanup BEFORE DELETE ON comments FOR EACH ROW EXECUTE FUNCTION host_legacy_comment_cleanup();
CREATE FUNCTION host_legacy_watch_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.fingerprint<>OLD.fingerprint OR NEW.size<>OLD.size THEN
  RAISE EXCEPTION 'Changed footage requires a new watcher video identity';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER host_legacy_watch_identity BEFORE UPDATE ON host_legacy_watch_videos FOR EACH ROW EXECUTE FUNCTION host_legacy_watch_identity();
