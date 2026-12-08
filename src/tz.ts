/**
 * The project runs on ONE time zone: India time (owner, 2026-12-08: "follow
 * one timezone, India time, all over the project for now").
 *
 * Imported FIRST by every entry point (main.ts, worker.ts, retention-cli.ts)
 * and by both Jest configs, so `new Date().getDate()`, `getHours()` and every
 * "today" in this process are India time whatever the machine's zone is.
 * The Postgres session uses the same zone (database.service.ts), so
 * CURRENT_DATE, ::date casts and date_trunc agree with it. Stored timestamps
 * are all timestamptz, so no stored value changes; only day boundaries and
 * the printed offset (+05:30) do.
 */
export const APP_TIME_ZONE = 'Asia/Kolkata';

process.env.TZ = APP_TIME_ZONE;

/**
 * `YYYY-MM-DD` of an instant in India time (the process zone). Use this, not
 * `toISOString().slice(0, 10)`, which is the UTC day: between 00:00 and 05:30
 * India time it is still yesterday. node-postgres also hands a `date` column
 * back as LOCAL midnight, which `toISOString()` would print as the day before.
 */
export function localDay(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
