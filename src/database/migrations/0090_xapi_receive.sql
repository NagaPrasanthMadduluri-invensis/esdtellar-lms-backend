--
-- 0090_xapi_receive.sql
--
-- xAPI receive (owner decisions X1 to X6, 2026-12-02). Spectra LMS becomes a
-- Learning Record Store for outside providers such as LinkedIn Learning.
--
--   xapi_connections      one named connection per provider per organisation,
--                         with a public client id and a HASHED secret
--   xapi_statements       an INDEX row per statement received, with what
--                         Spectra did with it (outcome). The raw statement JSON
--                         lives in Cloudflare R2, one object per statement at
--                         r2_key (owner decision R1). raw_pending holds the JSON
--                         only while R2 was unavailable, until it is moved
--                         there (decision R2: never lose a completion because
--                         storage is down)
--   external_completions  a completed or passed statement for a matched
--                         learner, the record the learner sees under
--                         My Courses, External completions
--   courses.xapi_completion_id
--                         the companion course that carries the hours, built
--                         the way an approved external certification's is
--                         (0036). Every list that excludes those companions
--                         excludes these too.
--
-- The permission manage_integrations is granted to every organisation's system
-- admin role, with a perm_version bump so existing tokens pick it up (the 0052
-- pattern). Additive and idempotent. No semicolons inside these comments.

CREATE TABLE IF NOT EXISTS xapi_connections (
  id              serial PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name            text NOT NULL,
  client_id       text NOT NULL UNIQUE,
  secret_hash     text NOT NULL,
  default_hours   numeric(6, 2),
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz,
  last_used_at    timestamptz
);
CREATE INDEX IF NOT EXISTS idx_xapi_connections_org ON xapi_connections (organization_id);

CREATE TABLE IF NOT EXISTS external_completions (
  id              serial PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id   integer NOT NULL REFERENCES xapi_connections(id) ON DELETE CASCADE,
  activity_id     text NOT NULL,
  title           text NOT NULL,
  provider_name   text NOT NULL,
  completed_at    timestamptz NOT NULL,
  hours           numeric(6, 2) NOT NULL DEFAULT 0,
  score           numeric(5, 2),
  passed          boolean,
  source          text NOT NULL DEFAULT 'xapi',
  course_id       integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id, connection_id, activity_id)
);
CREATE INDEX IF NOT EXISTS idx_external_completions_org_user ON external_completions (organization_id, user_id);

CREATE TABLE IF NOT EXISTS xapi_statements (
  id                     serial PRIMARY KEY,
  organization_id        integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connection_id          integer NOT NULL REFERENCES xapi_connections(id) ON DELETE CASCADE,
  statement_id           uuid NOT NULL,
  verb_id                text NOT NULL,
  activity_id            text NOT NULL,
  activity_name          text,
  actor_email            text,
  r2_key                 text NOT NULL,
  raw_pending            jsonb,
  received_at            timestamptz NOT NULL DEFAULT now(),
  outcome                text NOT NULL DEFAULT 'ignored'
                         CHECK (outcome IN ('matched', 'unmatched', 'ignored', 'discarded')),
  user_id                integer REFERENCES users(id) ON DELETE SET NULL,
  external_completion_id integer REFERENCES external_completions(id) ON DELETE SET NULL,
  UNIQUE (organization_id, statement_id)
);
CREATE INDEX IF NOT EXISTS idx_xapi_statements_org_outcome ON xapi_statements (organization_id, outcome, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_xapi_statements_received ON xapi_statements (received_at);
-- A test database built from an earlier draft of this file kept the raw JSON
-- in Postgres. Bring such a table to this shape (a no-op everywhere else).
ALTER TABLE xapi_statements ADD COLUMN IF NOT EXISTS r2_key text NOT NULL DEFAULT '';
ALTER TABLE xapi_statements ALTER COLUMN r2_key DROP DEFAULT;
ALTER TABLE xapi_statements ADD COLUMN IF NOT EXISTS raw_pending jsonb;
ALTER TABLE xapi_statements DROP COLUMN IF EXISTS raw;
CREATE INDEX IF NOT EXISTS idx_xapi_statements_pending ON xapi_statements (id) WHERE raw_pending IS NOT NULL;

ALTER TABLE courses ADD COLUMN IF NOT EXISTS xapi_completion_id integer
  REFERENCES external_completions(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_courses_xapi_completion
  ON courses (xapi_completion_id) WHERE xapi_completion_id IS NOT NULL;

WITH added AS (
  INSERT INTO role_permissions (role_id, permission)
  SELECT r.id, 'manage_integrations'
    FROM roles r
   WHERE r.key = 'admin'
     AND r.is_system = true
  ON CONFLICT (role_id, permission) DO NOTHING
  RETURNING role_id
)
UPDATE organizations o
   SET perm_version = o.perm_version + 1
 WHERE o.id IN (
   SELECT r.organization_id FROM roles r WHERE r.id IN (SELECT role_id FROM added)
 );
