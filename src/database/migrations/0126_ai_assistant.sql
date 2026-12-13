-- Admin AI learning assistant (v2 docs/ai-tutor/06-admin-assistant.md;
-- owner 2026-12-13: decisions A-D1 to A-D6 "yes").
--
-- organizations.ai_assistant_enabled: per-tenant switch, OFF by default (A13),
--   separate from the learner tutor's ai_tutor_enabled.
-- ai_assistant_conversations / ai_assistant_messages: the admin's own
--   questions and the answers, kept 30 days after the last message (retention
--   category ai_assistant_conversations, ASSISTANT_RETENTION_DAYS). Blocks hold
--   the tables and charts the admin saw (names included: they are the admin's
--   own report view); the model never saw those names (A3).
-- ai_assistant_usage: per-admin India-day counter for the daily cap (A12),
--   in the database so it survives restarts and multiple processes.
-- Idempotent.

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS ai_assistant_enabled integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS ai_assistant_conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_assistant_conversations_user ON ai_assistant_conversations (user_id, updated_at);
CREATE INDEX IF NOT EXISTS ai_assistant_conversations_age ON ai_assistant_conversations (updated_at);

CREATE TABLE IF NOT EXISTS ai_assistant_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES ai_assistant_conversations(id) ON DELETE CASCADE,
  organization_id integer NOT NULL,
  user_id         integer NOT NULL,
  role            text NOT NULL CHECK (role IN ('admin', 'assistant')),
  body            text NOT NULL,
  blocks          jsonb NOT NULL DEFAULT '[]'::jsonb,
  suggestions     jsonb NOT NULL DEFAULT '[]'::jsonb,
  followups       jsonb NOT NULL DEFAULT '[]'::jsonb,
  sources         jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes           jsonb NOT NULL DEFAULT '[]'::jsonb,
  kind            text,
  prompt_version  text,
  model           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_assistant_messages_conversation ON ai_assistant_messages (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS ai_assistant_usage (
  id              serial PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day             date NOT NULL,
  messages        integer NOT NULL DEFAULT 0,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_assistant_usage_user_day ON ai_assistant_usage (user_id, day);
