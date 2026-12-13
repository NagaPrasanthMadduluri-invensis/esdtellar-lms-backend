-- AI tutor, phase 1: the content index and conversations (v2 docs/ai-tutor/02 §8,
-- 04 §7; owner 2026-12-12 "yes to all, continue with tutor phase 1").
--
-- ai_content_sources  one row per readable asset (lesson body, captions, PDF,
--                     resource, ...) with its indexing status, shown to admins.
-- ai_content_chunks   searchable pieces with a citation locator. Keyword search
--                     (tsv) always works; the `embedding` column is added only
--                     where the pgvector extension is installed (see the DO
--                     block), so a database without it still boots.
-- ai_asset_cache      vision/OCR/speech results keyed by file content hash.
-- ai_tutor_conversations / ai_tutor_messages   30-day learner history.
-- Idempotent.

CREATE TABLE IF NOT EXISTS ai_content_sources (
  id                 serial PRIMARY KEY,
  organization_id    integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  course_id          integer NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  lesson_id          integer REFERENCES lessons(id) ON DELETE CASCADE,
  asset_ref          text NOT NULL,
  content_type       text NOT NULL,
  source_version     text NOT NULL,
  content_hash       text,
  status             text NOT NULL DEFAULT 'queued',
  status_reason      text,
  chunk_count        integer NOT NULL DEFAULT 0,
  quarantined_blocks integer NOT NULL DEFAULT 0,
  suspicious_blocks  integer NOT NULL DEFAULT 0,
  indexed_at         timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_content_sources_status_check CHECK (status IN
    ('queued', 'running', 'ready', 'partial', 'failed', 'skipped_too_large', 'unsupported', 'empty'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_content_sources_asset_ref ON ai_content_sources (asset_ref);
CREATE INDEX IF NOT EXISTS ai_content_sources_course ON ai_content_sources (course_id, lesson_id);
-- What a read did with pictures and narration (vision / transcription), for the
-- readiness view: { vision, speech, unread, unreadWhy, retry, pending }. NULL
-- when the asset has none. Added after 0125 first shipped on the branch, so
-- it is an ALTER (the runner re-applies every migration on boot).
ALTER TABLE ai_content_sources ADD COLUMN IF NOT EXISTS read_facts jsonb;

CREATE TABLE IF NOT EXISTS ai_content_chunks (
  id              bigserial PRIMARY KEY,
  source_id       integer NOT NULL REFERENCES ai_content_sources(id) ON DELETE CASCADE,
  organization_id integer NOT NULL,
  course_id       integer NOT NULL,
  module_id       integer,
  lesson_id       integer,
  asset_ref       text NOT NULL,
  content_type    text NOT NULL,
  locator         jsonb NOT NULL,
  heading         text,
  chunk_text      text NOT NULL,
  token_count     integer NOT NULL DEFAULT 0,
  suspicious      boolean NOT NULL DEFAULT false,
  embedding_model text,
  tsv             tsvector GENERATED ALWAYS AS (
                    to_tsvector('english', coalesce(heading, '') || ' ' || chunk_text)
                  ) STORED
);
CREATE INDEX IF NOT EXISTS ai_content_chunks_scope ON ai_content_chunks (course_id, lesson_id);
CREATE INDEX IF NOT EXISTS ai_content_chunks_source ON ai_content_chunks (source_id);
CREATE INDEX IF NOT EXISTS ai_content_chunks_tsv ON ai_content_chunks USING gin (tsv);

CREATE TABLE IF NOT EXISTS ai_asset_cache (
  content_hash text NOT NULL,
  extractor    text NOT NULL,
  model        text NOT NULL,
  output       jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (content_hash, extractor, model)
);

CREATE TABLE IF NOT EXISTS ai_tutor_conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id       integer NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  lesson_id       integer REFERENCES lessons(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_tutor_conversations_user ON ai_tutor_conversations (user_id, updated_at);

CREATE TABLE IF NOT EXISTS ai_tutor_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES ai_tutor_conversations(id) ON DELETE CASCADE,
  organization_id integer NOT NULL,
  user_id         integer NOT NULL,
  role            text NOT NULL CHECK (role IN ('learner', 'tutor')),
  body            text NOT NULL,
  mode            text,
  grounded        boolean,
  citations       jsonb NOT NULL DEFAULT '[]'::jsonb,
  followups       jsonb NOT NULL DEFAULT '[]'::jsonb,
  lesson_id       integer,
  prompt_version  text,
  model           text,
  input_tokens    integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_tutor_messages_conversation ON ai_tutor_messages (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS ai_tutor_messages_age ON ai_tutor_messages (created_at);

-- Semantic search where pgvector is installed. The dimension matches
-- AI_EMBEDDING_MODEL (see configuration.ts); a different model needs a new
-- migration. Without the extension this block does nothing and the tutor uses
-- keyword search only.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'ai_content_chunks' AND column_name = 'embedding'
    ) THEN
      EXECUTE 'ALTER TABLE ai_content_chunks ADD COLUMN embedding vector(1536)';
      EXECUTE 'CREATE INDEX IF NOT EXISTS ai_content_chunks_embedding ON ai_content_chunks USING hnsw (embedding vector_cosine_ops)';
    END IF;
  ELSE
    RAISE NOTICE 'pgvector not installed: AI tutor uses keyword search only';
  END IF;
END $$;
