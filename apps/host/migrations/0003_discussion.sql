-- Ordinary discussion is independent of agent requests and never queues inference.
CREATE TABLE host_discussion (
 id text PRIMARY KEY,
 sequence_id text NOT NULL REFERENCES host_sequences(id),
 author_id text NOT NULL REFERENCES users(id),
 revision_id text,
 body text NOT NULL CHECK(length(btrim(body)) > 0 AND length(body) <= 32000),
 idempotency_key text NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND 200),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(author_id,idempotency_key),
 FOREIGN KEY(sequence_id,revision_id) REFERENCES host_revisions(sequence_id,id)
);
CREATE INDEX host_discussion_sequence ON host_discussion(sequence_id,created_at,id);
