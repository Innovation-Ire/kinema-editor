-- Host credentials are references only; model and Drive tokens never belong here.
CREATE TABLE host_owner (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 user_id text NOT NULL UNIQUE REFERENCES users(id),
 password_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_device_sessions (
 id text PRIMARY KEY,
 user_id text NOT NULL REFERENCES users(id),
 token_hash text NOT NULL UNIQUE,
 csrf_hash text NOT NULL,
 device_name text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz
);
CREATE INDEX host_sessions_user ON host_device_sessions(user_id);
CREATE TABLE host_rate_limits (
 bucket text PRIMARY KEY,
 hits integer NOT NULL,
 reset_at timestamptz NOT NULL
);
CREATE TABLE host_project_members (
 project_id text NOT NULL REFERENCES projects(id),
 user_id text NOT NULL REFERENCES users(id),
 role text NOT NULL CHECK (role IN ('owner','editor','reviewer','viewer')),
 can_download boolean NOT NULL DEFAULT false,
 PRIMARY KEY(project_id,user_id)
);
CREATE TABLE host_media_roots (
 id text PRIMARY KEY,
 project_id text NOT NULL REFERENCES projects(id),
 real_path text NOT NULL,
 enabled boolean NOT NULL DEFAULT true,
 UNIQUE(project_id,real_path)
);
CREATE TABLE host_media (
 id text PRIMARY KEY,
 project_id text NOT NULL REFERENCES projects(id),
 video_id text REFERENCES videos(id),
 root_id text REFERENCES host_media_roots(id),
 kind text NOT NULL CHECK (kind IN ('original','proxy','preview','export')),
 original_name text NOT NULL,
 local_path text NOT NULL,
 sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
 size_bytes bigint NOT NULL CHECK(size_bytes >= 0),
 status text NOT NULL CHECK(status IN ('ready','missing','changed')),
 metadata jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(project_id,id),
 UNIQUE(project_id,sha256,kind)
);
CREATE FUNCTION host_immutable_media_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.id<>OLD.id OR NEW.project_id<>OLD.project_id OR NEW.sha256<>OLD.sha256
    OR NEW.size_bytes<>OLD.size_bytes OR NEW.kind<>OLD.kind THEN
  RAISE EXCEPTION 'Changed content requires a new immutable media identity';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER host_media_identity BEFORE UPDATE ON host_media
 FOR EACH ROW EXECUTE FUNCTION host_immutable_media_identity();
CREATE TABLE host_uploads (
 id text PRIMARY KEY,
 project_id text NOT NULL REFERENCES projects(id),
 user_id text NOT NULL REFERENCES users(id),
 original_name text NOT NULL,
 temporary_path text NOT NULL,
 expected_bytes bigint NOT NULL CHECK(expected_bytes >= 0),
 received_bytes bigint NOT NULL DEFAULT 0 CHECK(received_bytes >= 0 AND received_bytes <= expected_bytes),
 expected_sha256 text NOT NULL,
 content_type text NOT NULL,
 state text NOT NULL CHECK(state IN ('uploading','verifying','ready','cancelled','failed')),
 media_id text REFERENCES host_media(id),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_file_index (
 root_id text NOT NULL REFERENCES host_media_roots(id),
 relative_path text NOT NULL,
 media_id text REFERENCES host_media(id),
 size_bytes bigint NOT NULL,
 mtime_ns bigint NOT NULL,
 fingerprint text,
 missing boolean NOT NULL DEFAULT false,
 error text,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(root_id,relative_path)
);
CREATE TABLE host_object_metadata (
 key text PRIMARY KEY,
 local_path text NOT NULL,
 size_bytes bigint NOT NULL,
 etag text NOT NULL,
 metadata jsonb NOT NULL DEFAULT '{}',
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_playback_assets (
 id text PRIMARY KEY,
 media_id text NOT NULL REFERENCES host_media(id),
 state text NOT NULL,
 metadata jsonb NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_sequences (
 id text PRIMARY KEY,
 project_id text NOT NULL REFERENCES projects(id),
 name text NOT NULL,
 width integer NOT NULL CHECK(width > 0),
 height integer NOT NULL CHECK(height > 0),
 rate_num integer NOT NULL CHECK(rate_num > 0),
 rate_den integer NOT NULL CHECK(rate_den > 0),
 start_timecode text NOT NULL,
 drop_frame boolean NOT NULL DEFAULT false,
 audio_sample_rate integer NOT NULL CHECK(audio_sample_rate > 0),
 stack_id text NOT NULL UNIQUE,
 head_revision_id text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_requests (
 id text PRIMARY KEY,
 project_id text NOT NULL REFERENCES projects(id),
 sequence_id text NOT NULL REFERENCES host_sequences(id),
 requester_id text NOT NULL REFERENCES users(id),
 action text NOT NULL CHECK(action IN ('ask','edit','restore','export')),
 idempotency_key text NOT NULL,
 input_hash text NOT NULL,
 instructions text NOT NULL,
 original_revision_id text,
 target_revision_id text,
 original_video_id text REFERENCES videos(id),
 parent_comment_id text REFERENCES comments(id),
 selected_range jsonb,
 follow_up_request_id text REFERENCES host_requests(id),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','working','awaiting_clarification','rendering','published','completed','cancelled','failed')),
 result jsonb,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(requester_id,idempotency_key),
 CHECK(parent_comment_id IS NULL OR original_video_id IS NOT NULL)
);
CREATE TABLE host_revisions (
 id text PRIMARY KEY,
 sequence_id text NOT NULL REFERENCES host_sequences(id),
 parent_id text,
 author_id text NOT NULL REFERENCES users(id),
 request_id text NOT NULL UNIQUE REFERENCES host_requests(id),
 snapshot jsonb NOT NULL,
 operations jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(sequence_id,id),
 FOREIGN KEY(sequence_id,parent_id) REFERENCES host_revisions(sequence_id,id)
);
ALTER TABLE host_sequences ADD FOREIGN KEY(id,head_revision_id) REFERENCES host_revisions(sequence_id,id);
ALTER TABLE host_requests ADD FOREIGN KEY(sequence_id,original_revision_id) REFERENCES host_revisions(sequence_id,id);
ALTER TABLE host_requests ADD FOREIGN KEY(sequence_id,target_revision_id) REFERENCES host_revisions(sequence_id,id);
CREATE FUNCTION host_immutable_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Saved revisions are immutable'; END $$;
CREATE TRIGGER host_revisions_immutable BEFORE UPDATE OR DELETE ON host_revisions
 FOR EACH ROW EXECUTE FUNCTION host_immutable_revision();
CREATE TABLE host_revision_media (
 revision_id text NOT NULL REFERENCES host_revisions(id),
 media_id text NOT NULL REFERENCES host_media(id),
 sha256 text NOT NULL,
 PRIMARY KEY(revision_id,media_id)
);
CREATE TABLE host_jobs (
 id text PRIMARY KEY,
 request_id text NOT NULL UNIQUE REFERENCES host_requests(id),
 sequence_id text NOT NULL REFERENCES host_sequences(id),
 kind text NOT NULL CHECK(kind IN ('ask','edit','restore','export')),
 profile jsonb NOT NULL DEFAULT '{}',
 revision_id text REFERENCES host_revisions(id),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','completed','cancelled','failed','awaiting_clarification')),
 worker_id text,
 lease_until timestamptz,
 fence bigint NOT NULL DEFAULT 0,
 attempt integer NOT NULL DEFAULT 0,
 progress double precision NOT NULL DEFAULT 0 CHECK(progress >= 0 AND progress <= 1),
 cancel_requested boolean NOT NULL DEFAULT false,
 error text,
 available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX host_jobs_claim ON host_jobs(state,available_at,created_at,id);
CREATE UNIQUE INDEX host_jobs_one_edit ON host_jobs(sequence_id)
 WHERE state='running' AND kind IN ('edit','restore');
CREATE TABLE host_artifacts (
 id text PRIMARY KEY,
 job_id text NOT NULL REFERENCES host_jobs(id),
 revision_id text NOT NULL REFERENCES host_revisions(id),
 profile jsonb NOT NULL,
 local_path text NOT NULL UNIQUE,
 sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 size_bytes bigint NOT NULL CHECK(size_bytes >= 0),
 validation jsonb NOT NULL CHECK((validation->>'valid') IS NOT DISTINCT FROM 'true'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_publications (
 revision_id text PRIMARY KEY REFERENCES host_revisions(id),
 request_id text NOT NULL UNIQUE REFERENCES host_requests(id),
 video_id text NOT NULL UNIQUE REFERENCES videos(id),
 artifact_id text NOT NULL REFERENCES host_artifacts(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_replies (
 request_id text PRIMARY KEY REFERENCES host_requests(id),
 comment_id text UNIQUE REFERENCES comments(id),
 body text NOT NULL,
 result jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_event_clock (singleton boolean PRIMARY KEY CHECK(singleton), value bigint NOT NULL);
INSERT INTO host_event_clock VALUES(true,0);
CREATE TABLE host_events (
 id bigint PRIMARY KEY,
 project_id text NOT NULL REFERENCES projects(id),
 type text NOT NULL,
 data jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX host_events_project ON host_events(project_id,id);
CREATE TABLE host_drive_connections (
 id text PRIMARY KEY,
 project_id text NOT NULL REFERENCES projects(id),
 credential_ref text NOT NULL,
 root_folder_id text NOT NULL,
 include_descendants boolean NOT NULL DEFAULT false,
 autonomous_sourcing boolean NOT NULL DEFAULT false,
 state text NOT NULL CHECK(state IN ('active','paused','disconnected','revoked')),
 limits jsonb NOT NULL,
 last_complete_scan_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE host_drive_catalog (
 connection_id text NOT NULL REFERENCES host_drive_connections(id),
 file_id text NOT NULL,
 version text NOT NULL,
 original_name text NOT NULL,
 parent_id text NOT NULL,
 size_bytes bigint NOT NULL CHECK(size_bytes >= 0),
 checksum text,
 can_download boolean NOT NULL,
 discovery jsonb NOT NULL,
 inspection jsonb,
 download_state text NOT NULL DEFAULT 'discovered',
 media_id text REFERENCES host_media(id),
 seen_scan_id text NOT NULL,
 PRIMARY KEY(connection_id,file_id,version)
);
CREATE TABLE host_drive_downloads (
 id text PRIMARY KEY,
 connection_id text NOT NULL,
 file_id text NOT NULL,
 version text NOT NULL,
 project_id text NOT NULL REFERENCES projects(id),
 temporary_path text NOT NULL,
 received_bytes bigint NOT NULL DEFAULT 0,
 state text NOT NULL,
 media_id text REFERENCES host_media(id),
 UNIQUE(connection_id,file_id,version),
 FOREIGN KEY(connection_id,file_id,version) REFERENCES host_drive_catalog(connection_id,file_id,version)
);
