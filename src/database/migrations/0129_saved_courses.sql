-- Saved for later: catalogue courses a learner keeps without enrolling
-- (learner audit 2026-12-14). One row per person per course. Enrolling does
-- not remove the row; the learner removes it. Additive and idempotent.
CREATE TABLE IF NOT EXISTS saved_courses (
  organization_id integer     NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id         integer     NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  course_id       integer     NOT NULL REFERENCES courses (id) ON DELETE CASCADE,
  saved_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, course_id)
);

CREATE INDEX IF NOT EXISTS idx_saved_courses_org_user
  ON saved_courses (organization_id, user_id, saved_at DESC);
