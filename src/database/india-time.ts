import { sql, type SQL } from 'drizzle-orm';
import { APP_TIME_ZONE } from '@/tz';

/**
 * India time in SQL: the ONE place a query turns an instant into a day,
 * week, month or hour, or asks for "today" (BACKEND_STRUCTURE.md §6.5).
 *
 * The database session runs on the database's default zone (UTC), so
 * `CURRENT_DATE`, `col::date`, `date_trunc(…, col)`, `to_char(col, …)` and
 * `col >= 'YYYY-MM-DD'::date` would all cut days at UTC midnight (05:30 in
 * India). Every helper here names `Asia/Kolkata` explicitly, so the result
 * is the India day whatever the session zone is. A guard test
 * (`india-time.guard.spec.ts`) fails if server SQL uses one of those
 * constructs without going through this file.
 *
 * Instants are `timestamptz`. A `date` column, or a `text 'YYYY-MM-DD'`
 * column cast with `::date`, is already a calendar day and needs nothing.
 */

// A constant, never input.
const TZ = sql.raw(`'${APP_TIME_ZONE}'`);

/** A `YYYY-MM-DD` string (sent as a bound parameter) or a SQL day expression. */
export type DayInput = SQL | string;

const TRUNC_UNITS = ['day', 'week', 'month', 'quarter', 'year'] as const;
export type IndiaTruncUnit = (typeof TRUNC_UNITS)[number];

function dayExpr(day: DayInput): SQL {
  return typeof day === 'string' ? sql`${day}::date` : sql`(${day})::date`;
}

function truncUnit(unit: string): SQL {
  if (!(TRUNC_UNITS as readonly string[]).includes(unit)) {
    throw new Error(`"${unit}" is not an allowed date_trunc unit`);
  }
  return sql.raw(`'${unit}'`);
}

/** The India wall-clock `timestamp` (no zone) of an instant. */
export function indiaLocalSql(instant: SQL): SQL {
  return sql`((${instant}) AT TIME ZONE ${TZ})`;
}

/** The India day (`date`) of an instant. Replaces `instant::date`. */
export function indiaDaySql(instant: SQL): SQL {
  return sql`(${indiaLocalSql(instant)})::date`;
}

/** Today's India day (`date`). Replaces `CURRENT_DATE`. */
export function indiaTodaySql(): SQL {
  return indiaDaySql(sql`now()`);
}

/** `YYYY-MM` of an instant's India month. Replaces `to_char(instant, 'YYYY-MM')`. */
export function indiaMonthSql(instant: SQL): SQL {
  return sql`to_char(${indiaLocalSql(instant)}, 'YYYY-MM')`;
}

/** Day of the month (1-31, int) of an instant in India. */
export function indiaDayOfMonthSql(instant: SQL): SQL {
  return sql`EXTRACT(DAY FROM ${indiaLocalSql(instant)})::int`;
}

/** Hour (0-23, int) of an instant in India. */
export function indiaHourSql(instant: SQL): SQL {
  return sql`EXTRACT(HOUR FROM ${indiaLocalSql(instant)})::int`;
}

/**
 * First India day (`date`) of the day/week/month/quarter/year an instant
 * falls in. Weeks start on Monday. Throws on any other unit: the unit is
 * written into the SQL text, so it is never caller input.
 */
export function indiaTruncSql(unit: IndiaTruncUnit | string, instant: SQL): SQL {
  return sql`date_trunc(${truncUnit(unit)}, ${indiaLocalSql(instant)})::date`;
}

/**
 * The first moment of the India month `monthsBack` months ago, as an India
 * wall-clock `timestamp` (0 = this month). Turn it into an instant with
 * `indiaWallClockSql`.
 */
export function indiaMonthStartSql(monthsBack = 0): SQL {
  const back = Math.trunc(monthsBack);
  return sql`(date_trunc('month', ${indiaLocalSql(sql`now()`)}) - make_interval(months => ${back}::int))`;
}

/**
 * The last `months` India months, oldest first, as rows of
 * `(month 'YYYY-MM', start_at, end_at)`: `start_at` and `end_at` are the
 * instants the month starts and the next one starts. Use as a CTE or FROM.
 */
export function indiaMonthSeriesSql(months: number): SQL {
  const n = Math.max(1, Math.trunc(months));
  return sql`SELECT to_char(m, 'YYYY-MM') AS month,
         (m AT TIME ZONE ${TZ}) AS start_at,
         ((m + interval '1 month') AT TIME ZONE ${TZ}) AS end_at
    FROM generate_series(${indiaMonthStartSql(n - 1)}, ${indiaMonthStartSql(0)}, interval '1 month') AS m`;
}

/** The instant (`timestamptz`) an India day starts: 00:00 India time. */
export function indiaDayStartSql(day: DayInput): SQL {
  return sql`((${dayExpr(day)})::timestamp AT TIME ZONE ${TZ})`;
}

/** The instant (`timestamptz`) the India day AFTER `day` starts: the end of `day`, exclusive. */
export function indiaDayEndSql(day: DayInput): SQL {
  return indiaDayStartSql(sql`${dayExpr(day)} + 1`);
}

/**
 * `instant` falls on an India day from `from` to `to`, inclusive. Written as a
 * half-open range on the raw column, so an index on it still applies.
 */
export function indiaDaysWindowSql(instant: SQL, from: DayInput, to: DayInput): SQL {
  return sql`((${instant}) >= ${indiaDayStartSql(from)} AND (${instant}) < ${indiaDayEndSql(to)})`;
}

/**
 * The instant of an India wall clock: a `timestamp` (or text) such as a
 * session's date + end time, read as India time.
 */
export function indiaWallClockSql(localTs: SQL): SQL {
  return sql`((${localTs})::timestamp AT TIME ZONE ${TZ})`;
}

/** Alias of `indiaWallClockSql`, for an India-local timestamp from `indiaMonthStartSql`. */
export const indiaLocalToInstantSql = indiaWallClockSql;

/**
 * First day of the week/month/… a calendar day falls in, for a `date`
 * column (no zone involved).
 */
export function calendarTruncSql(unit: IndiaTruncUnit | string, day: SQL): SQL {
  return sql`date_trunc(${truncUnit(unit)}, (${day})::timestamp)::date`;
}

/**
 * A text `YYYY-MM-DD` column (`''` = none) as a `date`. Already a calendar
 * day, so no zone is involved; NULL when empty.
 */
export function textDaySql(text: SQL): SQL {
  return sql`(NULLIF(${text}, ''))::date`;
}

/** An instant as ISO 8601 UTC text (`…Z`). Replaces `instant::text`. */
export function isoInstantSql(instant: SQL): SQL {
  return sql`to_char((${instant}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/**
 * The UTC day (`date`) of an instant. Only for a rule documented as a UTC
 * day (the community post/answer daily cap, CONTEXT.md).
 */
export function utcDaySql(instant: SQL): SQL {
  return sql`((${instant}) AT TIME ZONE 'UTC')::date`;
}
