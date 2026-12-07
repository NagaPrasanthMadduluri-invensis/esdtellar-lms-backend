-- 0092_hris_connections.sql
--
-- HR sync from the HRIS Hub (owner decisions 2026-12-02, specs/hris-sync.md).
--
-- organization_hris_connections: one row per organization that pulls its
-- people from the HRIS Hub. The Hub's address is server config (HRIS_HUB_URL);
-- the key and the Hub company are per organization, entered by the Platform
-- admin. The key is stored ENCRYPTED (AES-256-GCM, common/crypto/secret-box)
-- and never returned; only its last four characters are, so the screen can say
-- which key is saved.
--
-- users.hris_locked_fields: the HR fields an Admin changed in the LMS on a
-- synced person. A sync never overwrites a field listed here; "Use HR value
-- again" removes it. Values: first_name, last_name, email, department,
-- location, job_role, employee_id, manager.
--
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS organization_hris_connections (
  organization_id   integer PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  hub_company_id    text        NOT NULL,
  hub_company_name  text,
  api_key_enc       text        NOT NULL,
  api_key_last4     text        NOT NULL,
  last_synced_at    timestamptz,
  last_sync_summary jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS hris_locked_fields text[] NOT NULL DEFAULT '{}';
