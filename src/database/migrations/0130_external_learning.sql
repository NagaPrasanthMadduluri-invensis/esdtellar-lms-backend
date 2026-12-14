-- Learning done elsewhere, self-reported (learner audit 2026-12-14): a book,
-- a conference, an outside course. Its minutes count as learning time
-- everywhere hours are summed (learning-hours `lessonSource`, source
-- 'external') and its day counts as a learning day for the streak.
-- No approval step in this version; admins see it marked "Self-reported".
-- Additive and idempotent.
CREATE TABLE IF NOT EXISTS external_learning (
  id              serial PRIMARY KEY,
  organization_id integer     NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id         integer     NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title           text        NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  kind            text        NOT NULL CHECK (kind IN ('course', 'book', 'article', 'video', 'podcast', 'event', 'other')),
  provider        text,
  url             text,
  minutes         integer     NOT NULL CHECK (minutes BETWEEN 5 AND 480),
  completed_on    date        NOT NULL,
  note            text        CHECK (note IS NULL OR char_length(note) <= 1000),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_external_learning_org_user
  ON external_learning (organization_id, user_id, completed_on DESC);
CREATE INDEX IF NOT EXISTS idx_external_learning_org_day
  ON external_learning (organization_id, completed_on);
