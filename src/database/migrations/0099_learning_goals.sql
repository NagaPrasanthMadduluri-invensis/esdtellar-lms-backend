-- Learning goals (2026-12-07, owner request).
--
-- organizations.yearly_hours_goal: the organisation's learning-hours goal for
-- the year, set by a tenant admin in Organization settings. NULL means the
-- built-in default of 120 hours (the 10 hours a month every screen used before).
-- Every monthly figure is this divided by 12.
--
-- users.weekly_goal_minutes: a learner's own weekly goal, set by themselves.
-- NULL means no weekly goal. Not seen by anyone else.
--
-- Additive and idempotent; no backfill.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS yearly_hours_goal integer;
ALTER TABLE users ADD COLUMN IF NOT EXISTS weekly_goal_minutes integer;
