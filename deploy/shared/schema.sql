-- Postgres is the system of record: who the students are, which containers they hold, every task and
-- every tool call. Queues only carry work; a lost message can be rebuilt from here.
CREATE TABLE IF NOT EXISTS students (
  id          text PRIMARY KEY,                 -- stu_<hash of email>, safe to put in logs and tags
  email       text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  cooldown_until timestamptz                    -- set when too many of the student's inputs were blocked
);

CREATE TABLE IF NOT EXISTS sessions (
  id            text PRIMARY KEY,
  student_id    text NOT NULL REFERENCES students(id),
  status        text NOT NULL CHECK (status IN ('starting','active','ended','failed')),
  container_ref text,                           -- ECS task ARN, or local process id
  queue_url     text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz,
  ended_at      timestamptz,
  end_reason    text
);
CREATE INDEX IF NOT EXISTS sessions_live ON sessions (student_id) WHERE status IN ('starting','active');

-- One row per attempt to start a container. This table is the rate limiter.
CREATE TABLE IF NOT EXISTS container_launches (
  id          bigserial PRIMARY KEY,
  student_id  text NOT NULL REFERENCES students(id),
  outcome     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS container_launches_recent ON container_launches (created_at);

CREATE TABLE IF NOT EXISTS tasks (
  id          text PRIMARY KEY,
  session_id  text REFERENCES sessions(id),
  student_id  text NOT NULL REFERENCES students(id),
  query       text NOT NULL,
  status      text NOT NULL CHECK (status IN ('queued','running','succeeded','failed','blocked','escalated','timed_out')),
  result      jsonb,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deadline_at timestamptz NOT NULL,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS tasks_open ON tasks (deadline_at) WHERE status IN ('queued','running');

-- Audit trail of every tool call the MCP gateway allowed or refused. Also the memory behind the
-- cross-server rule: what a task has already read decides what it may still call.
CREATE TABLE IF NOT EXISTS mcp_calls (
  id          bigserial PRIMARY KEY,
  task_id     text NOT NULL,
  session_id  text,
  student_id  text NOT NULL,
  server      text NOT NULL,
  tool        text NOT NULL,
  decision    text NOT NULL CHECK (decision IN ('allowed','denied','error')),
  reason      text,
  findings    jsonb,
  duration_ms integer,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcp_calls_task ON mcp_calls (task_id);

-- Work a person has to look at: the guard was unsure, or a student keeps tripping the guardrails.
CREATE TABLE IF NOT EXISTS escalations (
  id          bigserial PRIMARY KEY,
  task_id     text,
  student_id  text NOT NULL,
  reason      text NOT NULL,
  detail      jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE TABLE IF NOT EXISTS notes (
  id          bigserial PRIMARY KEY,
  student_id  text NOT NULL,
  title       text NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
