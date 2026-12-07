-- 0097_service_conversations.sql
--
-- Edstellar Services: a searchable course list, course training requests and
-- a real conversation per request (owner request 2026-12-07).
--
-- 1. edstellar_courses: Edstellar's own course list. PLATFORM-OWNED, so it has
--    no organization_id (same standing as the SERVICE_NAMES catalogue). Loaded
--    by scripts/import-edstellar-courses.mjs, empty until that runs. The
--    search column is a stored generated tsvector (name A, category B,
--    description C) so type-ahead is one indexed query and no extension is
--    needed.
--
-- 2. service_requests gains kind (service or course_training), a courses
--    snapshot, the training details, and one read marker per side for the
--    unread counts.
--
-- 3. service_request_messages: the conversation. One table holds both the
--    messages and the status changes (kind) so the timeline is one ordered
--    query. organization_id is denormalised from the request for orgScope.
--
-- 4. Every non-empty response_note becomes the first Edstellar message of its
--    request, once (guarded by NOT EXISTS). The column stays as a mirror.
--
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS edstellar_courses (
  id          serial PRIMARY KEY,
  public_id   uuid NOT NULL DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  category    text NOT NULL,
  description text NOT NULL DEFAULT '',
  is_active   boolean NOT NULL DEFAULT true,
  search      tsvector GENERATED ALWAYS AS (
                setweight(to_tsvector('simple', coalesce(name, '')), 'A') ||
                setweight(to_tsvector('simple', coalesce(category, '')), 'B') ||
                setweight(to_tsvector('simple', coalesce(description, '')), 'C')
              ) STORED,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS edstellar_courses_public_id_key
  ON edstellar_courses (public_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_edstellar_courses_name_category
  ON edstellar_courses (lower(name), lower(category));

CREATE INDEX IF NOT EXISTS idx_edstellar_courses_search
  ON edstellar_courses USING GIN (search);

CREATE INDEX IF NOT EXISTS idx_edstellar_courses_category_name
  ON edstellar_courses (category, name)
  WHERE is_active;

ALTER TABLE service_requests
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'service';

ALTER TABLE service_requests
  ADD COLUMN IF NOT EXISTS courses jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE service_requests
  ADD COLUMN IF NOT EXISTS training jsonb;

ALTER TABLE service_requests
  ADD COLUMN IF NOT EXISTS org_last_read_at timestamptz;

ALTER TABLE service_requests
  ADD COLUMN IF NOT EXISTS edstellar_last_read_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_service_requests_kind_created
  ON service_requests (kind, created_at DESC);

CREATE TABLE IF NOT EXISTS service_request_messages (
  id              serial PRIMARY KEY,
  request_id      integer NOT NULL REFERENCES service_requests (id) ON DELETE CASCADE,
  organization_id integer NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('message', 'status')),
  side            text NOT NULL CHECK (side IN ('org', 'edstellar')),
  author_user_id  integer REFERENCES users (id) ON DELETE SET NULL,
  author_name     text NOT NULL,
  body            text CHECK (body IS NULL OR char_length(body) <= 2000),
  status_from     text,
  status_to       text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_service_request_messages_request
  ON service_request_messages (request_id, created_at);

CREATE INDEX IF NOT EXISTS idx_service_request_messages_request_side
  ON service_request_messages (request_id, side, created_at);

INSERT INTO service_request_messages
  (request_id, organization_id, kind, side, author_user_id, author_name, body, created_at)
SELECT sr.id, sr.organization_id, 'message', 'edstellar', NULL, 'Edstellar',
       sr.response_note, sr.updated_at
  FROM service_requests sr
 WHERE btrim(coalesce(sr.response_note, '')) <> ''
   AND NOT EXISTS (
     SELECT 1 FROM service_request_messages m WHERE m.request_id = sr.id
   );
