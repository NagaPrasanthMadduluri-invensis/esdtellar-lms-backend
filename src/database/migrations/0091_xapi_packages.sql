-- xAPI packages beside SCORM (owner decision X1b, 2026-12-02; BACKEND_STRUCTURE §10.73).
-- Admins upload Tin Can (tincan.xml) and cmi5 (cmi5.xml) packages into the
-- same library, storage and player as SCORM. Launched content reports to
-- Spectra's own LRS with a per-launch credential, and its completions count
-- exactly like SCORM: lesson progress, hours, points, certificates.
-- Additive and idempotent.

-- Which standard a library package follows. Existing rows are SCORM.
ALTER TABLE scorm_packages ADD COLUMN IF NOT EXISTS standard text NOT NULL DEFAULT 'scorm';
DO $$ BEGIN
  ALTER TABLE scorm_packages ADD CONSTRAINT scorm_packages_standard_check
    CHECK (standard IN ('scorm', 'tincan', 'cmi5'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- The activity IRI the package reports against (Tin Can activity id or cmi5 AU id).
ALTER TABLE scorm_packages ADD COLUMN IF NOT EXISTS activity_id text;
-- cmi5 AU settings the LMS hands the content in LaunchData.
ALTER TABLE scorm_packages ADD COLUMN IF NOT EXISTS cmi5_move_on text;
ALTER TABLE scorm_packages ADD COLUMN IF NOT EXISTS cmi5_mastery_score numeric(4, 3);

-- One row per launch of an xAPI package: the per-launch credential, scoped to
-- ONE learner + ONE package + organisation, never the org's connection secret.
CREATE TABLE IF NOT EXISTS xapi_launches (
  id               serial PRIMARY KEY,
  organization_id  integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  package_id       integer NOT NULL REFERENCES scorm_packages(id) ON DELETE CASCADE,
  registration     uuid NOT NULL UNIQUE,
  secret_hash      text NOT NULL,
  -- cmi5 only: the one-time fetch token (sha256) and when it was used.
  fetch_hash       text,
  fetch_used_at    timestamptz,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_xapi_launches_org_user_pkg ON xapi_launches (organization_id, user_id, package_id);
CREATE INDEX IF NOT EXISTS idx_xapi_launches_expires ON xapi_launches (expires_at);

-- Statements from launched packages have no connection; they name the launch.
ALTER TABLE xapi_statements ALTER COLUMN connection_id DROP NOT NULL;
ALTER TABLE xapi_statements ADD COLUMN IF NOT EXISTS launch_id integer REFERENCES xapi_launches(id) ON DELETE SET NULL;
ALTER TABLE xapi_statements ADD COLUMN IF NOT EXISTS package_id integer REFERENCES scorm_packages(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_xapi_statements_package ON xapi_statements (package_id) WHERE package_id IS NOT NULL;

-- xAPI State API documents (resume data), per learner + package.
CREATE TABLE IF NOT EXISTS xapi_state (
  id               serial PRIMARY KEY,
  organization_id  integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  package_id       integer NOT NULL REFERENCES scorm_packages(id) ON DELETE CASCADE,
  activity_id      text NOT NULL,
  registration     text NOT NULL DEFAULT '',
  state_id         text NOT NULL,
  content          text NOT NULL,
  content_type     text NOT NULL DEFAULT 'application/octet-stream',
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id, package_id, activity_id, registration, state_id)
);
