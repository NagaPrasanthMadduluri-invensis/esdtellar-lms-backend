-- 0080_user_hris_ids.sql
--
-- The HRIS ids on a person (owner decision 2026-12-01), so a later HRMS sync
-- matches people by id rather than by work email or employee number, which
-- can change. Same pair as organization_departments / organization_locations
-- (0079):
--   hub_id    = the HRIS Hub's stable id for the employee (the match key)
--   remote_id = the employee's id inside the HR system itself (support only;
--               it changes if the client changes HR system)
--
-- Both NULLABLE and empty for everyone today. Only people who come from an
-- HRMS will ever have them: people added by hand or Bulk import, outside
-- trainers, platform admins and every organization without an HRMS stay NULL.
--
-- One hub_id per organization: a sync can never link one HR record to two
-- accounts. Partial, so any number of people can have none.
--
-- Additive and idempotent. Nothing writes these yet.

ALTER TABLE users ADD COLUMN IF NOT EXISTS hub_id    text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS remote_id text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_org_hub_id
  ON users (organization_id, hub_id) WHERE hub_id IS NOT NULL;
