-- Due-date lock: a learner asks for more time on an overdue course, an Admin
-- answers with a new due date (run 2026-12-07-due-date-lock).
--
-- Additive and idempotent. No backfill, no permission added (the Admin side
-- reuses assign_learning), so no grant migration and no forced sign-out.
CREATE TABLE IF NOT EXISTS due_date_extension_requests (
  id                  serial PRIMARY KEY,
  organization_id     integer NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  assignment_id       integer NOT NULL REFERENCES user_course_assignments (id) ON DELETE CASCADE,
  user_id             integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  course_id           integer NOT NULL REFERENCES courses (id) ON DELETE CASCADE,
  reason              text    NOT NULL,
  status              text    NOT NULL DEFAULT 'pending',
  due_date_at_request text,
  new_due_date        text,
  decided_by          integer REFERENCES users (id) ON DELETE SET NULL,
  decided_at          timestamptz,
  decision_note       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- At most one PENDING request per assignment, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS due_ext_one_pending_per_assignment
  ON due_date_extension_requests (assignment_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_due_ext_assignment
  ON due_date_extension_requests (assignment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_due_ext_org_status
  ON due_date_extension_requests (organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_due_ext_user ON due_date_extension_requests (user_id);
CREATE INDEX IF NOT EXISTS idx_due_ext_course ON due_date_extension_requests (course_id);
