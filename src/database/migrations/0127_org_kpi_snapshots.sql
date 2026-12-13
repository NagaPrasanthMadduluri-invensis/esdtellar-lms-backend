-- One row per organization per India day: the dashboard figures that only
-- exist as "today" (v2 dashboard trend tiles, owner 2026-12-13).
--
-- completion_rate, in_progress and overdue are computed live from current
-- state and cannot be rebuilt for a past day: an unassigned course, a reset
-- attempt or a moved due date leaves no trace. So the worker writes today's
-- values every night and the Analytics series reads them back. Figures only,
-- no learner rows: nothing personal is stored. Idempotent.

CREATE TABLE IF NOT EXISTS org_kpi_snapshots (
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  day             date    NOT NULL,
  total_learners  integer NOT NULL,
  completion_rate integer NOT NULL,
  in_progress     integer NOT NULL,
  overdue         integer NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, day)
);
