-- 0093_achievement_celebrations.sql
--
-- The Learner Home achievement celebration (owner request 2026-12-03,
-- CONTEXT.md "Achievement celebration").
--
-- notifications.celebrated_at: when Home played this notification's
-- celebration. Kept on the server, not in the browser, so it never replays on
-- a refresh, another device or the next sign-in. NULL = not celebrated yet.
--
-- learner_milestones: the personal bests a learner has reached (points,
-- learning streak, leaderboard tier), one row each, so a milestone is
-- announced once ever. The first evaluation for a learner records what they
-- already hold SILENTLY (value 0 marks that baseline), so turning this on does
-- not announce months-old milestones to everybody at once.
--
-- Additive and idempotent.

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS celebrated_at timestamptz;

CREATE TABLE IF NOT EXISTS learner_milestones (
  id               serial PRIMARY KEY,
  organization_id  integer NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id          integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind             text NOT NULL,
  value            integer NOT NULL,
  reached_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind, value)
);
