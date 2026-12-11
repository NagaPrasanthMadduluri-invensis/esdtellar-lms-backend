/**
 * The Company profile's closed lists (0103, 2026-12-11). One place, so the DTO,
 * the service and the client's option labels cannot drift apart.
 */

/** Head-count bands. */
export const COMPANY_SIZES = ['1-50', '51-200', '201-500', '501-1000', '1001-5000', '5001+'] as const;

/** How dates are written in emails and exports. Tokens are date-fns style. */
export const DATE_FORMATS = ['d MMM yyyy', 'dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd'] as const;

/** The first day of the working week. */
export const WEEK_STARTS = ['monday', 'sunday', 'saturday'] as const;

/**
 * The default for due-date reminders on new assignments:
 *   standard   7, 3 and 1 days before, and on the day (what the worker sends today)
 *   light      1 day before and on the day
 *   off        none
 */
export const DUE_REMINDERS = ['standard', 'light', 'off'] as const;

/** Accent colours for emails: the brand violet and a few neutral alternatives, never free hex. */
export const EMAIL_ACCENTS = ['violet', 'indigo', 'teal', 'slate'] as const;

/**
 * Old IANA names the ICU list still prefers, and the names people use now.
 * ICU lists `Asia/Calcutta`, not `Asia/Kolkata`; both work everywhere.
 */
export const RENAMED_ZONES: Record<string, string> = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Europe/Kiev': 'Europe/Kyiv',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
};

/** Every IANA time zone this Node knows, under its current name, e.g. Asia/Kolkata. */
export const TIME_ZONES: readonly string[] = Intl.supportedValuesOf('timeZone').map((z) => RENAMED_ZONES[z] ?? z);

/** Whether `value` is a time zone this runtime can format in (current and older names both). */
export function isTimeZone(value: unknown): boolean {
  if (typeof value !== 'string' || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Every ISO 4217 currency this Node knows, e.g. INR. */
export const CURRENCIES: readonly string[] = Intl.supportedValuesOf('currency');

export const DEFAULT_TIME_ZONE = 'Asia/Kolkata';
