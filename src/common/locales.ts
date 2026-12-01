/**
 * The languages Spectra LMS is shown in (`specs/i18n.md`), catalogue-as-code.
 *
 * The same five the marketing site ships. Course content is never translated:
 * a locale changes what the PRODUCT says, not what an admin wrote.
 *
 * A person's own choice (`users.locale`) wins; NULL means "follow my
 * organisation" (`organizations.default_locale`), and an unknown value at any
 * level falls through to English rather than failing a page (0077).
 */
export const LOCALES = ['en', 'es', 'fr', 'ar', 'pt-BR'] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'en';

/** Right-to-left scripts among LOCALES. */
export const RTL_LOCALES: readonly Locale[] = ['ar'];

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

export function effectiveLocale(
  personal: string | null | undefined,
  organizationDefault: string | null | undefined,
): Locale {
  if (isLocale(personal)) return personal;
  if (isLocale(organizationDefault)) return organizationDefault;
  return DEFAULT_LOCALE;
}
