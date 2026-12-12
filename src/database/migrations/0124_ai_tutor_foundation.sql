-- AI tutor, phase 0 (owner 2026-12-12: "yes to all, start phase 0";
-- plan in v2 docs/ai-tutor/05-implementation-plan.md, decisions D5 and D8).
--
-- organizations.ai_tutor_enabled: per-tenant switch, OFF by default (D5).
-- ai_usage_ledger: token use and cost of every model call that names a usage
--   context; counts only, never prompt or output text.
-- ai_tutor_usage: per-learner India-day counter for the tutor's daily cap,
--   held in the database so it survives restarts and multiple processes.
-- Idempotent.

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS ai_tutor_enabled integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS ai_usage_ledger (
  id              bigserial PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         integer REFERENCES users(id) ON DELETE SET NULL,
  feature         text NOT NULL,
  model           text NOT NULL,
  input_tokens    integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  cost_usd        numeric(12, 6) NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_usage_ledger_org_feature_time
  ON ai_usage_ledger (organization_id, feature, created_at);

CREATE TABLE IF NOT EXISTS ai_tutor_usage (
  id              serial PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day             date NOT NULL,
  messages        integer NOT NULL DEFAULT 0,
  input_tokens    integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_tutor_usage_user_day ON ai_tutor_usage (user_id, day);
