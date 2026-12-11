-- Company profile fields (2026-12-11, owner request: "add these all fields to
-- database and open them").
--
-- Sixteen tenant-editable details the Company profile page showed as "Coming
-- soon". All nullable or defaulted, so every existing organization stays valid;
-- which ones are required is the form's rule, not the database's (an org
-- provisioned in a hurry is still a tenant).
--
-- Kept apart from contact_name / contact_email / contact_phone (0026): those are
-- Edstellar's commercial contact, written only by the platform.
--
-- Additive and idempotent; no backfill.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS legal_name text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS company_size text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS website text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS tax_id text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS registered_address text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS primary_phone text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS support_email text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS privacy_email text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS it_email text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS time_zone text NOT NULL DEFAULT 'Asia/Kolkata';
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS date_format text NOT NULL DEFAULT 'd MMM yyyy';
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS week_start text NOT NULL DEFAULT 'monday';
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS currency text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS email_accent text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS sign_in_message text;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS due_reminders text NOT NULL DEFAULT 'standard';
