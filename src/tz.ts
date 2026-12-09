/**
 * The project runs on ONE time zone: India time (owner, 2026-12-08: "follow
 * one timezone, India time, all over the project for now").
 *
 * Imported FIRST by every entry point (main.ts, worker.ts, retention-cli.ts)
 * and by both Jest configs, so `new Date().getDate()`, `getHours()` and every
 * "today" in this process are India time whatever the machine's zone is.
 *
 * The Postgres session is NOT set to India time (owner, 2026-12-09): it runs
 * on the database's default zone (UTC). Every SQL day, week, month, hour and
 * "today" names India time through `database/india-time.ts`, and instants
 * leave the API as ISO `…Z` (`database/iso-timestamps.ts`). Server code that
 * needs the India day of a timestamp it read uses `indiaDayOf` below, never
 * `.slice(0, 10)` of the timestamp text (that is the UTC day).
 */
import { pgTimestamptzToIso } from './database/iso-timestamps';

export const APP_TIME_ZONE = 'Asia/Kolkata';

process.env.TZ = APP_TIME_ZONE;

/**
 * `YYYY-MM-DD` of an instant in India time (the process zone). Use this, not
 * `toISOString().slice(0, 10)`, which is the UTC day: between 00:00 and 05:30
 * India time it is still yesterday.
 */
export function localDay(d: Date = new Date()): string {
  // Named zone, not the process clock: a test runner (or a host) that never
  // picked up TZ would otherwise give the UTC day between 00:00 and 05:30.
  return INDIA_DAY.format(d);
}

const INDIA_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: APP_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The India day (`YYYY-MM-DD`) of a value read from the database or the API.
 *
 * - A bare `YYYY-MM-DD` is a calendar day and is returned as is.
 * - Anything else (ISO `…Z`, Postgres timestamptz text, a Date) is an instant,
 *   formatted in India time with `Intl` (so it does not depend on the process
 *   zone either).
 * - null, undefined, '' and unparseable values give null.
 */
export function indiaDayOf(v: string | Date | null | undefined): string | null {
  if (v == null || v === '') return null;
  if (typeof v === 'string' && CALENDAR_DAY.test(v)) return v;
  const at = v instanceof Date ? v : new Date(pgTimestamptzToIso(String(v)));
  if (Number.isNaN(at.getTime())) return null;
  return INDIA_DAY.format(at);
}

/** The India month (`YYYY-MM`) of a value, as `indiaDayOf`. */
export function indiaMonthOf(v: string | Date | null | undefined): string | null {
  return indiaDayOf(v)?.slice(0, 7) ?? null;
}

/** Postgres timestamptz text → ISO 8601 UTC (`…Z`); other values unchanged. */
export const toIsoInstant = pgTimestamptzToIso;
