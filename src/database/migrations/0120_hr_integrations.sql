-- HR system integrations (v2 brief 2026-12-11-hrms-integrations-plan.md).
--
-- An organization's admin (manage_integrations) connects ONE HR system
-- (BambooHR, Breathe HR or Workable), reads its employees, matches the HR
-- fields and values to the LMS, previews and imports. This is separate from
-- the platform-run HRIS Hub sync (organization_hris_connections, 0092), which
-- is unchanged.
--
-- credentials_enc: AES-256-GCM (common/crypto/secret-box), never returned.
-- staged_enc: the employees last read from the HR system, encrypted the same
--   way. Personal data: cleared by the import, and by a sweep after 7 days.
-- field_catalogue: field names, fill rates and MASKED examples only.
-- field_matches / value_matches: the admin's choices (JSON, see the service).
--
-- People imported this way carry users.hub_id = '<provider>:<HR id>' (for
-- example 'bamboohr:42') and users.remote_id = the HR id, so the existing
-- per-organization unique index on hub_id (0080) keeps one LMS person per HR
-- record. Additive and idempotent.

CREATE TABLE IF NOT EXISTS organization_hr_connections (
  organization_id     integer PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  provider            text NOT NULL CHECK (provider IN ('bamboohr', 'breathe', 'workable')),
  credentials_enc     text NOT NULL,
  config              jsonb NOT NULL DEFAULT '{}'::jsonb,
  key_last4           text NOT NULL,
  account_name        text,
  connected_summary   text,
  fetch_state         text NOT NULL DEFAULT 'idle' CHECK (fetch_state IN ('idle', 'running', 'failed')),
  fetch_error         jsonb,
  fetch_started_at    timestamptz,
  staged_enc          text,
  staged_count        integer,
  staged_at           timestamptz,
  field_catalogue     jsonb,
  field_matches       jsonb NOT NULL DEFAULT '{}'::jsonb,
  value_matches       jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_import_at      timestamptz,
  last_import_summary jsonb,
  created_by          integer REFERENCES users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_org_hr_connections_staged_at
  ON organization_hr_connections (staged_at) WHERE staged_at IS NOT NULL;
