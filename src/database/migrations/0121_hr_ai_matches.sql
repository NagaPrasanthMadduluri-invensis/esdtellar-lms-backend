-- HR import: automatic AI matching (v2 brief 2026-12-11-hrms-integrations-plan.md, owner 2026-12-11:
-- "add AI to map the fields automatically").
--
-- ai_matches: what the AI matched automatically after the last read, so the screen can label those
-- choices "AI matched" with the reason, and offer its less certain guesses as suggestions. Field names,
-- masked shapes and the organization's own list names only; never a person's details. Additive and
-- idempotent.
ALTER TABLE organization_hr_connections ADD COLUMN IF NOT EXISTS ai_matches jsonb;
