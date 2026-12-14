--
-- 0132_history_import.sql
--
-- Learning history import (owner 2026-12-14, contract D1 to D9). An Admin
-- with manage_integrations uploads the CSV or Excel export of a company's old
-- LMS. Each accepted row becomes an External completion (0090) with
-- source = 'import', carrying the original date, hours and score, and the same
-- companion course an xAPI completion gets, so Learning hours, Analytics and
-- reports count it on its original day. No certificate, no Points, no email,
-- no notification, no account.
--
--   history_import_batches  one upload: its settings, counts, status and
--                           result. Kept after the import, as the audit trail
--                           (no personal data in it).
--   history_import_rows     the parsed rows a preview staged for the commit,
--                           with the matched person and the outcome. Deleted
--                           when the batch is discarded or imported (problem
--                           rows stay for the error report) and 7 days after
--                           the preview at the latest (D8). The uploaded file
--                           itself is never stored.
--   external_completions    connection_id becomes NULLABLE (an imported row
--                           has no xAPI connection). New import_batch_id (the
--                           batch that CREATED the row, which is what Undo
--                           deletes), certificate_number, certificate_expiry.
--                           A CHECK keeps an xAPI row tied to its connection.
--                           Imported rows are unique on (organization, person,
--                           activity_id) where activity_id is the import key:
--                           provider, normalised title and completion day.
--
-- Additive and idempotent: the runner re-applies every file on every boot.
-- No semicolons inside these comments.

CREATE TABLE IF NOT EXISTS history_import_batches (
  id              serial PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  committed_by    integer REFERENCES users(id) ON DELETE SET NULL,
  source_name     text NOT NULL,
  file_name       text NOT NULL,
  default_hours   numeric(6, 2) NOT NULL DEFAULT 0,
  date_format     text NOT NULL DEFAULT 'DMY',
  status          text NOT NULL DEFAULT 'previewed'
                  CHECK (status IN ('previewed', 'importing', 'imported', 'failed',
                                    'discarded', 'undoing', 'undone', 'expired')),
  counts          jsonb NOT NULL DEFAULT '{}'::jsonb,
  columns         jsonb NOT NULL DEFAULT '{}'::jsonb,
  progress_total  integer NOT NULL DEFAULT 0,
  progress_done   integer NOT NULL DEFAULT 0,
  result_created  integer,
  result_updated  integer,
  result_unchanged integer,
  result_failed   integer,
  undone_count    integer,
  attempts        integer NOT NULL DEFAULT 0,
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '7 days',
  committed_at    timestamptz,
  finished_at     timestamptz,
  undo_until      timestamptz,
  undone_at       timestamptz,
  discarded_at    timestamptz
);
CREATE INDEX IF NOT EXISTS idx_history_import_batches_org
  ON history_import_batches (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_history_import_batches_open
  ON history_import_batches (status, updated_at) WHERE status IN ('importing', 'undoing', 'previewed');

CREATE TABLE IF NOT EXISTS history_import_rows (
  id                 bigserial PRIMARY KEY,
  batch_id           integer NOT NULL REFERENCES history_import_batches(id) ON DELETE CASCADE,
  organization_id    integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  row_no             integer NOT NULL,
  user_id            integer REFERENCES users(id) ON DELETE CASCADE,
  email              text,
  employee_id        text,
  course             text,
  completed_on       date,
  hours              numeric(6, 2),
  score              numeric(5, 2),
  provider           text,
  certificate_number text,
  certificate_expiry date,
  activity_key       text,
  raw                jsonb NOT NULL DEFAULT '{}'::jsonb,
  outcome            text NOT NULL
                     CHECK (outcome IN ('ready', 'update', 'duplicate', 'unmatched', 'skipped', 'error')),
  reason             text,
  done               boolean NOT NULL DEFAULT false,
  result             text CHECK (result IN ('created', 'updated', 'unchanged', 'failed')),
  completion_id      integer,
  UNIQUE (batch_id, row_no)
);
CREATE INDEX IF NOT EXISTS idx_history_import_rows_todo
  ON history_import_rows (batch_id, id) WHERE NOT done AND outcome IN ('ready', 'update');
CREATE INDEX IF NOT EXISTS idx_history_import_rows_user ON history_import_rows (user_id);

ALTER TABLE external_completions ALTER COLUMN connection_id DROP NOT NULL;
ALTER TABLE external_completions ADD COLUMN IF NOT EXISTS import_batch_id integer
  REFERENCES history_import_batches(id) ON DELETE SET NULL;
ALTER TABLE external_completions ADD COLUMN IF NOT EXISTS certificate_number text;
ALTER TABLE external_completions ADD COLUMN IF NOT EXISTS certificate_expiry date;
ALTER TABLE external_completions DROP CONSTRAINT IF EXISTS external_completions_source_check;
ALTER TABLE external_completions ADD CONSTRAINT external_completions_source_check
  CHECK (source IN ('xapi', 'import') AND (source <> 'xapi' OR connection_id IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS uq_external_completions_import
  ON external_completions (organization_id, user_id, activity_id) WHERE source = 'import';
CREATE INDEX IF NOT EXISTS idx_external_completions_batch
  ON external_completions (import_batch_id) WHERE import_batch_id IS NOT NULL;
