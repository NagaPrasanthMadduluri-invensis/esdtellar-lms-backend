-- 0111_ordering_free_text_pending_review.sql
--
-- Two new question types (course management brief item 8) and the review
-- state the second one needs.
--
--   ordering    options-backed. Each option carries correct_position, its
--               place in the right sequence (1 = first). Graded all or
--               nothing: the whole sequence right, or the question is wrong.
--   freetext    answer-backed but NOT auto-graded. model_answer (optional) is
--               a note for the grader and max_length caps the learner's text.
--
-- An attempt that contains a free-text question is stored with status
-- pending_review and is_passed 0. Its score and percentage hold the
-- auto-graded part only until an admin or trainer grades it, which sets
-- status graded, is_passed, graded_by, graded_at and feedback in one
-- conditional update, so a second grade of the same attempt is refused.
-- Every existing attempt is graded.
--
-- The learner's typed text is kept on the answer row (answer_text), with an
-- optional per-answer note from the grader (feedback). An ordering answer
-- keeps its submitted option sequence there as a JSON array.
--
-- The permission grade_assessments is granted to every organisation's system
-- admin role, with a perm_version bump so existing tokens pick it up (the 0052
-- pattern). A trainer or other role gets it from the roles matrix.
--
-- Additive and idempotent. No semicolons inside these comments.

ALTER TABLE assessment_options   ADD COLUMN IF NOT EXISTS correct_position integer;
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS model_answer text;
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS max_length integer;

ALTER TABLE user_assessment_attempts ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'graded';
DO $$ BEGIN
  ALTER TABLE user_assessment_attempts ADD CONSTRAINT user_assessment_attempts_status_check
    CHECK (status IN ('graded', 'pending_review'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE user_assessment_attempts ADD COLUMN IF NOT EXISTS graded_by integer
  REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE user_assessment_attempts ADD COLUMN IF NOT EXISTS graded_at timestamptz;
ALTER TABLE user_assessment_attempts ADD COLUMN IF NOT EXISTS feedback text;

-- The grading queue: pending attempts of one organisation, oldest first.
CREATE INDEX IF NOT EXISTS idx_attempts_pending_review
  ON user_assessment_attempts (organization_id, submitted_at)
  WHERE status = 'pending_review';

ALTER TABLE user_assessment_answers ADD COLUMN IF NOT EXISTS answer_text text;
ALTER TABLE user_assessment_answers ADD COLUMN IF NOT EXISTS feedback text;

WITH added AS (
  INSERT INTO role_permissions (role_id, permission)
  SELECT r.id, 'grade_assessments'
    FROM roles r
   WHERE r.key = 'admin'
     AND r.is_system = true
  ON CONFLICT (role_id, permission) DO NOTHING
  RETURNING role_id
)
UPDATE organizations o
   SET perm_version = o.perm_version + 1
 WHERE o.id IN (
   SELECT r.organization_id FROM roles r WHERE r.id IN (SELECT role_id FROM added)
 );
