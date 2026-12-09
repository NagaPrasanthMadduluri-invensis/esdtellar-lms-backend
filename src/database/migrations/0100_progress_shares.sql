-- My progress shared with a manager, for a date range (run
-- 2026-12-09-progress-range-share).
--
-- Additive and idempotent. No backfill, no permission added: the viewer is
-- the learner's CURRENT reporting-line manager (users.manager_id) or an admin
-- holding view_employees, checked by the service on every read.
--
-- `id` is an integer so notifications.subject_id, activity_log.subject_id and
-- audit_log.entity_id can point at a share; `public_id` is what URLs and the
-- API carry (the 0046 pattern). `expired` is not stored: it is read from
-- expires_at, so a share cannot stay open because a sweep did not run.
CREATE TABLE IF NOT EXISTS progress_shares (
  id              serial PRIMARY KEY,
  public_id       uuid        NOT NULL DEFAULT gen_random_uuid(),
  organization_id integer     NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  learner_id      integer     NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  manager_id      integer     REFERENCES users (id) ON DELETE SET NULL,
  range_from      date        NOT NULL,
  range_to        date        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  status          text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped')),
  stopped_at      timestamptz,
  CONSTRAINT progress_shares_range_check CHECK (range_from <= range_to)
);

CREATE UNIQUE INDEX IF NOT EXISTS progress_shares_public_id_key
  ON progress_shares (public_id);
-- At most one ACTIVE share per learner, enforced by the database. Creating a
-- share stops the earlier one in the same transaction.
CREATE UNIQUE INDEX IF NOT EXISTS progress_shares_one_active_per_learner
  ON progress_shares (learner_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_progress_shares_org_learner
  ON progress_shares (organization_id, learner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_progress_shares_manager
  ON progress_shares (manager_id);
