-- Time indexes for the learning-minutes sources (2026-12-09, My progress by
-- date range, review fix F1).
--
-- The range page's department and organization comparison sums every
-- learner's minutes inside ONE window. LearningHoursRepository.lessonSource
-- and scormTimes now push that window into each branch
-- (`completed_at >= from AND completed_at < to + 1`, likewise `updated_at`),
-- and these indexes let the planner read only the window's rows instead of
-- the organization's whole history on every request.
--
-- Additive and idempotent; no backfill.
CREATE INDEX IF NOT EXISTS idx_ulc_org_completed_at
  ON user_lesson_completions (organization_id, completed_at);
CREATE INDEX IF NOT EXISTS idx_video_progress_org_updated_at
  ON lesson_video_progress (organization_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_scorm_tracking_org_updated_at
  ON scorm_tracking (organization_id, updated_at);
