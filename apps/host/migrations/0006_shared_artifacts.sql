-- Each job retains its own authorization/provenance row for a shared immutable render.
ALTER TABLE host_artifacts DROP CONSTRAINT host_artifacts_local_path_key;
CREATE INDEX host_artifacts_local_path_idx ON host_artifacts(local_path);
