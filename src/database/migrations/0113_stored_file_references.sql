-- 0113_stored_file_references.sql
--
-- Stored files are shared, not owned (brief 2026-12-11, item 11; plan decision:
-- reference-count, never copy). A duplicated course points at the SAME stored
-- objects as its original: lesson videos, captions and documents, lesson and
-- course resources, the thumbnail and question/body images, and the SCORM /
-- xAPI package row itself.
--
-- So no delete may assume a stored object is its own. Every place that
-- removes one (MediaService.discardObject / discardCourseThumbnail, the SCORM
-- package delete) first counts the rows that still name it, after its own
-- row is gone, and keeps the object when any remains. The count is computed
-- (EXISTS over the referencing columns), not kept in a counter table: there is
-- nothing to drift. See specs/course-duplicate.md.
--
-- These indexes are what keep that check an index probe rather than a scan of
-- every lesson. Partial (only rows that hold a value), so they cost nothing
-- for the many rows that do not. Thumbnail-style paths are indexed only for
-- the server-stored form (`/uploads/course-thumbnails/...`), the only form a
-- delete ever touches; the check repeats that predicate so the planner can use
-- them. `lessons.body_html` (images embedded in a text lesson) is matched by
-- substring and cannot use an index; text lessons are few.
--
-- SCORM packages need no index: `idx_lessons_scorm_package` (0007) already
-- serves "which lessons use this package".
--
-- Additive and idempotent.

CREATE INDEX IF NOT EXISTS idx_lessons_video_key
  ON lessons (video_key) WHERE video_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lessons_caption_key
  ON lessons (caption_key) WHERE caption_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lessons_document_key
  ON lessons (document_key) WHERE document_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lesson_resources_file_key
  ON lesson_resources (file_key) WHERE file_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_course_resources_file_key
  ON course_resources (file_key) WHERE file_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_courses_stored_thumbnail
  ON courses (thumbnail_url) WHERE thumbnail_url LIKE '/uploads/course-thumbnails/%';
CREATE INDEX IF NOT EXISTS idx_assessment_questions_stored_image
  ON assessment_questions (image_url) WHERE image_url LIKE '/uploads/course-thumbnails/%';
