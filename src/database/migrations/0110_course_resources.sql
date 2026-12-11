-- 0110_course_resources.sql
--
-- Course-wide files: the same shape as lesson_resources (0006), attached to a
-- course instead of a lesson. A handbook, a glossary, a reading list that
-- belongs to the whole course rather than to one lesson.
--
-- Same rules as a lesson resource: an uploaded file (file_key, presigned
-- through POST /admin/media/document/presign and checked in storage before
-- the row is written) or an external link (url). `source` says which half is
-- live. Reference material: no duration, never reaches learning hours or
-- completion.
--
-- Content table (contentScope): organization_id is the owning course's org,
-- and the composite FK makes that a database guarantee, not a convention —
-- a resource can never belong to another org's course. Deleting the course
-- deletes its resources.
--
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS course_resources (
  id serial PRIMARY KEY,
  organization_id integer NOT NULL,
  course_id integer NOT NULL,
  title text NOT NULL,
  resource_type text NOT NULL DEFAULT 'other',
  source text NOT NULL,
  file_key text,
  file_name text,
  file_size_bytes integer,
  mime_type text,
  url text,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE course_resources DROP CONSTRAINT IF EXISTS fk_course_resources_org_course;
ALTER TABLE course_resources ADD CONSTRAINT fk_course_resources_org_course
  FOREIGN KEY (organization_id, course_id)
  REFERENCES courses (organization_id, id) ON DELETE CASCADE;

ALTER TABLE course_resources DROP CONSTRAINT IF EXISTS course_resources_source_check;
ALTER TABLE course_resources ADD CONSTRAINT course_resources_source_check
  CHECK (source IN ('upload', 'link'));

-- Always read for one course, in display order.
CREATE INDEX IF NOT EXISTS idx_course_resources_org_course
  ON course_resources (organization_id, course_id, sort_order);
