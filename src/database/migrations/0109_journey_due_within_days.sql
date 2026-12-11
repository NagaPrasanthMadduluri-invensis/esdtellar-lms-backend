-- 0109_journey_due_within_days.sql
--
-- A learning path's relative deadline ("Due within N days"). When it is set
-- and an assign call sends no `due_date`, the due date is the enrolment day
-- (India time) plus N days. An explicit `due_date` on the call still wins.
-- NULL means the path has no default and the assign call must send a date,
-- which is the behaviour before this migration.
--
-- Only NEW assignments read it: changing N never moves a due date that has
-- already been written to journey_enrollments / user_course_assignments.
--
-- Additive and idempotent.

ALTER TABLE journeys ADD COLUMN IF NOT EXISTS due_within_days integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'journeys_due_within_days_range'
  ) THEN
    ALTER TABLE journeys
      ADD CONSTRAINT journeys_due_within_days_range
      CHECK (due_within_days IS NULL OR (due_within_days >= 1 AND due_within_days <= 3650));
  END IF;
END $$;
