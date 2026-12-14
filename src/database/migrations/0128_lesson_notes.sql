-- Personal notes on a lesson (learner audit 2026-12-14).
--
-- Private to the learner who wrote them: no admin route reads this table.
-- Deleted with the person's data (retention erase) and listed in My data.
-- `video_seconds` is where in a video lesson the note was taken, if anywhere.
-- Additive and idempotent.
CREATE TABLE IF NOT EXISTS lesson_notes (
  id              serial PRIMARY KEY,
  organization_id integer     NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id         integer     NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  lesson_id       integer     NOT NULL REFERENCES lessons (id) ON DELETE CASCADE,
  body            text        NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  video_seconds   integer     CHECK (video_seconds IS NULL OR video_seconds >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_lesson_notes_user_lesson
  ON lesson_notes (organization_id, user_id, lesson_id, created_at DESC);
