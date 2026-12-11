-- 0112_course_availability.sql
--
-- Course availability (brief 2026-12-11, item 4): an enrolment window, an
-- approval step and a seat limit. specs/course-availability.md has the rules.
--
-- courses.available_from / available_until — calendar days (India), both
--   inclusive, both nullable (NULL = open on that side). They govern
--   ENROLMENT only: a learner who already holds the course keeps it after the
--   window closes. Outside the window every enrolment path answers 409
--   (`not_open_yet` / `closed`) and the learner catalogue hides the course.
-- courses.enrolment_requires_approval — 0/1, like self_enrol. A catalogue
--   enrolment becomes a PENDING request an admin approves or rejects. An
--   admin assignment is itself the approval and is never held pending.
-- courses.seat_limit — NULL = no limit. Seats are counted per tenant
--   (assignments are activity, so a shared platform course has one limit per
--   org), over every assignment row: completed learners KEEP their seats
--   (plan decision 2026-12-11). Pending requests hold no seat. Lowering the
--   limit below the current count removes nobody; it only stops new seats.
--
-- course_enrolment_requests — one row per request. Activity: organization_id
--   is the learner's org. At most one PENDING row per learner per course
--   (partial unique index); approved / rejected rows stay as history, and a
--   rejected learner may ask again.
--
-- Additive and idempotent. Existing courses read as open, no approval, no
-- limit, which is exactly today's behaviour.

ALTER TABLE courses ADD COLUMN IF NOT EXISTS available_from date;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS available_until date;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS enrolment_requires_approval integer NOT NULL DEFAULT 0;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS seat_limit integer;

ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_available_window_order;
ALTER TABLE courses ADD CONSTRAINT courses_available_window_order
  CHECK (available_from IS NULL OR available_until IS NULL OR available_until >= available_from);

ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_seat_limit_positive;
ALTER TABLE courses ADD CONSTRAINT courses_seat_limit_positive
  CHECK (seat_limit IS NULL OR seat_limit >= 1);

CREATE TABLE IF NOT EXISTS course_enrolment_requests (
  id serial PRIMARY KEY,
  organization_id integer NOT NULL,
  course_id integer NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending',
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by integer REFERENCES users(id) ON DELETE SET NULL,
  decision_reason text
);

ALTER TABLE course_enrolment_requests DROP CONSTRAINT IF EXISTS course_enrolment_requests_status_check;
ALTER TABLE course_enrolment_requests ADD CONSTRAINT course_enrolment_requests_status_check
  CHECK (status IN ('pending', 'approved', 'rejected'));

CREATE UNIQUE INDEX IF NOT EXISTS course_enrolment_requests_one_pending
  ON course_enrolment_requests (organization_id, user_id, course_id)
  WHERE status = 'pending';

-- The admin list: one course's requests in this org, newest first.
CREATE INDEX IF NOT EXISTS idx_course_enrolment_requests_org_course
  ON course_enrolment_requests (organization_id, course_id, status, requested_at DESC);
