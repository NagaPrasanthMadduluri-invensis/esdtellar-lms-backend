-- 0077_locales.sql
--
-- Product languages (specs/i18n.md, owner decision 2026-11-30).
--
-- organizations.default_locale: the language an organisation's people see
-- unless they choose their own. users.locale: a person's own choice; NULL
-- means follow the organisation. Codes are the five in common/locales.ts.
--
-- Additive and idempotent. Existing rows become 'en' / NULL, so nobody's
-- screen changes until somebody picks a language.

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS default_locale text NOT NULL DEFAULT 'en';
ALTER TABLE users ADD COLUMN IF NOT EXISTS locale text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organizations_default_locale_check') THEN
    ALTER TABLE organizations ADD CONSTRAINT organizations_default_locale_check
      CHECK (default_locale IN ('en', 'es', 'fr', 'ar', 'pt-BR'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_locale_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_locale_check
      CHECK (locale IS NULL OR locale IN ('en', 'es', 'fr', 'ar', 'pt-BR'));
  END IF;
END $$;
