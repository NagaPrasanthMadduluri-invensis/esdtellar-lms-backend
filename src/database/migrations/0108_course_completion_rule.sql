-- Custom course completion rules (brief 2026-12-11, item 6).
--
-- courses.completion_rule: NULL = the default rule every course has always
-- had (all active lessons + every active assessment passed), unchanged.
-- Otherwise JSON validated by src/common/completion-rule.ts:
--   { "lessons": "all" | { "percent": 1-100 },
--     "assessments": "all" | [{ "assessment_id": 12, "min_score": 70 }] }
--
-- course_completions: the moment a learner completed a course, recorded ONCE
-- (UNIQUE per org/user/course) by the completion seam
-- (CertificatesService.autoIssue). It is
--   * the exactly-once guard for the "Course completed" notification on a
--     course whose certificate is switched off (0105), and
--   * the record of a completion under a custom rule (by_rule = true). Every
--     "is this course complete?" reader treats a by_rule row as complete, so
--     a completion is never revoked when the rule changes: before a rule is
--     changed, everyone complete under the old definition is recorded with
--     by_rule = true (CoursesService.update). A changed rule therefore applies
--     to NEW completions only (plan decision 2026-12-11).
-- For a course with no rule, rows with by_rule = false are informational:
-- readers keep deriving completion exactly as before.
--
-- Activity: organization_id is the learner's org. No backfill: courses with
-- no rule do not read the table, and a rule change records what it needs.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS completion_rule jsonb;

CREATE TABLE IF NOT EXISTS course_completions (
  id serial PRIMARY KEY,
  organization_id integer NOT NULL,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id integer NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  completed_at timestamptz NOT NULL DEFAULT now(),
  by_rule boolean NOT NULL DEFAULT false,
  CONSTRAINT course_completions_org_user_course_unique UNIQUE (organization_id, user_id, course_id)
);
CREATE INDEX IF NOT EXISTS idx_course_completions_course_user ON course_completions (course_id, user_id);
