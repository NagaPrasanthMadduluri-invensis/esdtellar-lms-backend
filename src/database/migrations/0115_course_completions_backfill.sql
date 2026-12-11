-- 0115_course_completions_backfill.sql
--
-- Owner 2026-12-11: "with the certificate off, that should not block the
-- course completion". From this release a course is completed when a
-- course_completions row exists (or, for a course with no custom rule, when
-- the learner meets the default rule right now), see
-- src/modules/journeys/course-complete.sql.ts. Readers that used the
-- certificates table or the 100%-of-lessons rule as their proxy for
-- completion now read that one definition, so every completion that happened
-- before course_completions existed (0108) is recorded here.
--
-- Sources, in this order, each ON CONFLICT DO NOTHING (an existing row keeps
-- its date and its by_rule flag):
--   1. every learner who meets the course's CURRENT definition (the default
--      rule, or the course's completion_rule from 0108), dated when it was
--      met: the later of their last lesson and their first pass. This is the
--      same moment the leaderboard dates a course completion, so points keep
--      their dates and their price.
--   2. every certificate ever issued for a course, revoked ones excepted,
--      dated issued_at. This keeps a completion whose certificate outlived
--      the definition (lessons added later, a session training, an admin's
--      manual issue).
-- A revoked certificate is not an award and no reader counted it as one, so
-- it adds nothing here (its learner is still recorded by source 1 when they
-- meet the definition). Journey certificates (course_id NULL) are for paths,
-- not courses.
--
-- Organization: the learner's org (activity, the same as autoIssue's scope).
--
-- Runs ONCE. Migrations re-run on every boot, and a backfill that kept
-- re-running would freeze every derived completion at each restart, so the
-- block is guarded by a marker row in course_completion_backfills and runs as
-- one transaction. Idempotent and additive: it only inserts.
-- No semicolons inside these comments.

CREATE TABLE IF NOT EXISTS course_completion_backfills (
  name text PRIMARY KEY,
  ran_at timestamptz NOT NULL DEFAULT now(),
  inserted integer NOT NULL DEFAULT 0
);

DO $$
DECLARE
  n_derived integer := 0;
  n_certs integer := 0;
BEGIN
  IF EXISTS (SELECT 1 FROM course_completion_backfills WHERE name = '0115') THEN
    RETURN;
  END IF;

  WITH pairs AS (
    SELECT DISTINCT u.organization_id, ulc.user_id, l.course_id
      FROM user_lesson_completions ulc
      JOIN lessons l ON l.id = ulc.lesson_id
      JOIN users u ON u.id = ulc.user_id
  ),
  facts AS (
    SELECT p.organization_id, p.user_id, p.course_id, c.completion_rule AS rule,
           (SELECT COUNT(*) FROM lessons l JOIN course_modules cm ON cm.id = l.module_id
             WHERE cm.course_id = p.course_id AND l.is_active = 1 AND cm.is_active = 1) AS total,
           (SELECT COUNT(*) FROM lessons l JOIN course_modules cm ON cm.id = l.module_id
             WHERE cm.course_id = p.course_id AND l.is_active = 1 AND cm.is_active = 1
               AND EXISTS (SELECT 1 FROM user_lesson_completions x
                            WHERE x.lesson_id = l.id AND x.user_id = p.user_id)) AS done
      FROM pairs p
      JOIN courses c ON c.id = p.course_id
  ),
  met AS (
    SELECT f.* FROM facts f
     WHERE f.total > 0
       -- Lessons: all of them, or the rule's percentage rounded up.
       AND f.done >= CASE
             WHEN f.rule IS NOT NULL AND jsonb_typeof(f.rule -> 'lessons') = 'object'
               THEN CEIL(f.total * ((f.rule -> 'lessons' ->> 'percent')::numeric) / 100)
             ELSE f.total END
       -- Assessments: every active one passed (default and "all"), or each
       -- listed ACTIVE one passed / at its min_score (best graded attempt).
       AND CASE
             WHEN f.rule IS NOT NULL AND jsonb_typeof(f.rule -> 'assessments') = 'array' THEN
               NOT EXISTS (
                 SELECT 1 FROM jsonb_array_elements(f.rule -> 'assessments') req
                   JOIN assessments a ON a.id = (req ->> 'assessment_id')::int
                    AND a.course_id = f.course_id AND a.is_active = 1
                  WHERE NOT CASE
                    WHEN req ->> 'min_score' IS NOT NULL THEN
                      COALESCE((SELECT MAX(t.percentage) FROM user_assessment_attempts t
                                 WHERE t.assessment_id = a.id AND t.user_id = f.user_id
                                   AND t.status <> 'pending_review'), -1)
                        >= (req ->> 'min_score')::int
                    ELSE EXISTS (SELECT 1 FROM user_assessment_attempts t
                                  WHERE t.assessment_id = a.id AND t.user_id = f.user_id
                                    AND t.is_passed = 1)
                  END
               )
             ELSE
               NOT EXISTS (
                 SELECT 1 FROM assessments a
                  WHERE a.course_id = f.course_id AND a.is_active = 1
                    AND NOT EXISTS (SELECT 1 FROM user_assessment_attempts t
                                     WHERE t.assessment_id = a.id AND t.user_id = f.user_id
                                       AND t.is_passed = 1)
               )
           END
  ),
  ins AS (
    INSERT INTO course_completions (organization_id, user_id, course_id, by_rule, completed_at)
    SELECT m.organization_id, m.user_id, m.course_id, m.rule IS NOT NULL,
           COALESCE(GREATEST(
             (SELECT MAX(ulc.completed_at) FROM user_lesson_completions ulc
                JOIN lessons l ON l.id = ulc.lesson_id
               WHERE l.course_id = m.course_id AND ulc.user_id = m.user_id),
             (SELECT MIN(t.submitted_at) FROM user_assessment_attempts t
                JOIN assessments a ON a.id = t.assessment_id
               WHERE a.course_id = m.course_id AND t.user_id = m.user_id
                 AND t.is_passed = 1)
           ), now())
      FROM met m
    ON CONFLICT (organization_id, user_id, course_id) DO NOTHING
    RETURNING 1
  )
  SELECT COUNT(*) INTO n_derived FROM ins;

  WITH ins AS (
    INSERT INTO course_completions (organization_id, user_id, course_id, by_rule, completed_at)
    SELECT DISTINCT ON (ce.organization_id, ce.user_id, ce.course_id)
           ce.organization_id, ce.user_id, ce.course_id,
           c.completion_rule IS NOT NULL, ce.issued_at
      FROM certificates ce
      JOIN courses c ON c.id = ce.course_id
      JOIN users u ON u.id = ce.user_id
     WHERE ce.course_id IS NOT NULL
       AND ce.journey_id IS NULL
       AND ce.is_revoked = 0
     ORDER BY ce.organization_id, ce.user_id, ce.course_id, ce.issued_at
    ON CONFLICT (organization_id, user_id, course_id) DO NOTHING
    RETURNING 1
  )
  SELECT COUNT(*) INTO n_certs FROM ins;

  INSERT INTO course_completion_backfills (name, inserted)
  VALUES ('0115', n_derived + n_certs)
  ON CONFLICT (name) DO NOTHING;
END $$;
