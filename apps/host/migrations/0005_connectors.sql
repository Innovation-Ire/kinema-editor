-- Connector metadata and durable allowances; credentials remain in protected host storage.
CREATE TABLE IF NOT EXISTS host_model_connection (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), credential_ref text NOT NULL,
 background_authorized boolean NOT NULL DEFAULT false, verified_at timestamptz, model text,
 state text NOT NULL DEFAULT 'disconnected' CHECK(state IN ('connected','disconnected')), message text);
 CREATE TABLE IF NOT EXISTS host_agent_usage (
 bucket text NOT NULL, day date NOT NULL, tokens bigint NOT NULL CHECK(tokens>=0), PRIMARY KEY(bucket,day));
 CREATE TABLE IF NOT EXISTS host_agent_reservations (
 id text PRIMARY KEY, request_id text NOT NULL REFERENCES host_requests(id), requester_id text NOT NULL,
 project_id text NOT NULL, day date NOT NULL, reserved bigint NOT NULL CHECK(reserved>0), settled boolean NOT NULL DEFAULT false);
 CREATE TABLE IF NOT EXISTS host_drive_job_usage (
 request_id text PRIMARY KEY REFERENCES host_requests(id), bytes bigint NOT NULL CHECK(bytes>=0));
 INSERT INTO host_model_connection(singleton,credential_ref) VALUES(true,'oauth-openai') ON CONFLICT DO NOTHING;
