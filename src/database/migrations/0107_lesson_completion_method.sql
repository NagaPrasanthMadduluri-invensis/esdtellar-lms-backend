-- Lesson completion method (brief 2026-12-11, item 5).
--
-- completion_method: NULL = the type's default, which is exactly today's
-- behaviour (src/common/lesson-completion.ts). Otherwise one of opened |
-- manual | viewed_percent | time_spent | package_reported, validated per type
-- by the service (closed list in code, free text here, like content_type).
-- completion_threshold: percent for viewed_percent, minutes for time_spent,
-- NULL for the rest.
--
-- lesson_views: when a learner FIRST opened a lesson, the clock time_spent
-- reads for a lesson with no measured runtime. Activity (the learner's org),
-- one row per learner per lesson, written on the learner's lesson read.
--
-- Additive and idempotent; no backfill.
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS completion_method text;
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS completion_threshold integer;

CREATE TABLE IF NOT EXISTS lesson_views (
  id serial PRIMARY KEY,
  organization_id integer NOT NULL,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lesson_id integer NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  first_opened_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lesson_views_user_lesson_unique UNIQUE (user_id, lesson_id)
);
CREATE INDEX IF NOT EXISTS idx_lesson_views_lesson ON lesson_views (lesson_id);
