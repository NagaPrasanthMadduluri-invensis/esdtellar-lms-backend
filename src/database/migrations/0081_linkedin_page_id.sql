-- 0081_linkedin_page_id.sql
--
-- The organisation's LinkedIn Company Page ID (owner decision 2026-12-02), so a
-- learner's "Add to LinkedIn profile" names their EMPLOYER as the issuer, with
-- the employer's logo. Digits only, set by an Admin in Organization settings.
-- NULL (the default) means the link sends the organisation's name instead,
-- which LinkedIn shows without a logo.
--
-- Additive and idempotent.

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS linkedin_page_id text;
