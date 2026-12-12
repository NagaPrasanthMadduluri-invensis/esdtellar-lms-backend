-- HR import: three more HR systems and upload by file (owner 2026-12-12:
-- "Zoho People, Factorial HR and Bitrix24 as full connection by API also file
-- upload; Breathe HR, BambooHR, Workable also should have both options").
--
-- provider: adds zoho_people, factorialhr, bitrix24.
-- source: 'api' (read with the stored key) or 'file' (an uploaded export;
--   no key is stored, credentials_enc holds an encrypted empty object).
-- Idempotent: the provider check is replaced on every run.

ALTER TABLE organization_hr_connections DROP CONSTRAINT IF EXISTS organization_hr_connections_provider_check;
ALTER TABLE organization_hr_connections ADD CONSTRAINT organization_hr_connections_provider_check
  CHECK (provider IN ('bamboohr', 'breathe', 'workable', 'zoho_people', 'factorialhr', 'bitrix24'));

ALTER TABLE organization_hr_connections ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'api';
ALTER TABLE organization_hr_connections DROP CONSTRAINT IF EXISTS organization_hr_connections_source_check;
ALTER TABLE organization_hr_connections ADD CONSTRAINT organization_hr_connections_source_check CHECK (source IN ('api', 'file'));
