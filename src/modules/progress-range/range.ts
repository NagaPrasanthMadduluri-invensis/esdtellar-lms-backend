/**
 * The pure rules of My progress by date range (0100): which ranges are
 * allowed, how a range is cut into chart buckets, and the per-course facts
 * that need no database.
 *
 * Every day here is an India day (`src/tz.ts`) written `YYYY-MM-DD`, and
 * every range is inclusive at both ends. Day arithmetic is done on UTC
 * midnights so no time zone or daylight rule can move a day.
 */

/** A resolved, allowed range. */
export interface DayRange {
  from: string;
  to: string;
  /** Days in the range, both ends counted. */
  days: number;
}

export type RangeErrorCode = 'RANGE_INVALID' | 'RANGE_FUTURE' | 'RANGE_TOO_LONG';

/**
 * A refused range. The service turns it into a 422 with the same three keys;
 * it is a plain error here so this file needs nothing from Nest.
 */
export class RangeRuleError extends Error {
  constructor(
    readonly code: RangeErrorCode,
    message: string,
    readonly errors: Partial<Record<'from' | 'to', string>>,
  ) {
    super(message);
    this.name = 'RangeRuleError';
  }
}

/** Days in a range with no dates given: the last 30, today included. */
export const DEFAULT_RANGE_DAYS = 30;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar day in `YYYY-MM-DD` (2026-02-30 is not one). */
export function isIsoDay(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DAY.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

function toUtc(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function fromUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** `day` moved by `n` days (negative goes back). */
export function addDays(day: string, n: number): string {
  const date = toUtc(day);
  date.setUTCDate(date.getUTCDate() + n);
  return fromUtc(date);
}

/** Days from `from` to `to`, both counted (`from = to` is 1). */
export function daysInclusive(from: string, to: string): number {
  return Math.round((toUtc(to).getTime() - toUtc(from).getTime()) / 86_400_000) + 1;
}

/**
 * The same day one calendar year earlier. A 29 February becomes 28 February,
 * because the year before has no 29th.
 */
export function yearBefore(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const lastOfMonth = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  return fromUtc(new Date(Date.UTC(y - 1, m - 1, Math.min(d, lastOfMonth))));
}

/**
 * Checks a requested range, or gives the default one.
 *
 *   neither given          -> today - 29 .. today
 *   only one given         -> RANGE_INVALID on the missing one
 *   not a real day         -> RANGE_INVALID on that field
 *   from after to          -> RANGE_INVALID on `to`
 *   to after today         -> RANGE_FUTURE on `to`
 *   from on or before the
 *   same day a year before -> RANGE_TOO_LONG on `from`
 *
 * Never corrected silently: a range that is refused says why.
 */
export function resolveRange(
  from: string | null | undefined,
  to: string | null | undefined,
  today: string,
): DayRange {
  const hasFrom = from !== undefined && from !== null && from !== '';
  const hasTo = to !== undefined && to !== null && to !== '';

  if (!hasFrom && !hasTo) {
    const start = addDays(today, -(DEFAULT_RANGE_DAYS - 1));
    return { from: start, to: today, days: DEFAULT_RANGE_DAYS };
  }
  if (!hasFrom) {
    throw new RangeRuleError('RANGE_INVALID', 'Choose a start date.', {
      from: 'Choose a start date.',
    });
  }
  if (!hasTo) {
    throw new RangeRuleError('RANGE_INVALID', 'Choose an end date.', {
      to: 'Choose an end date.',
    });
  }
  if (!isIsoDay(from)) {
    throw new RangeRuleError('RANGE_INVALID', 'The start date is not a real date.', {
      from: 'Enter the start date as YYYY-MM-DD.',
    });
  }
  if (!isIsoDay(to)) {
    throw new RangeRuleError('RANGE_INVALID', 'The end date is not a real date.', {
      to: 'Enter the end date as YYYY-MM-DD.',
    });
  }
  if (from > to) {
    throw new RangeRuleError(
      'RANGE_INVALID',
      'Choose a start date on or before the end date.',
      { to: 'The end date must be on or after the start date.' },
    );
  }
  if (to > today) {
    throw new RangeRuleError('RANGE_FUTURE', "The range can't end after today.", {
      to: "The end date can't be after today.",
    });
  }
  if (from <= yearBefore(to)) {
    throw new RangeRuleError('RANGE_TOO_LONG', 'Choose a range of 12 months or less.', {
      from: 'Choose a range of 12 months or less.',
    });
  }
  return { from, to, days: daysInclusive(from, to) };
}

/** The window of the same length just before the range. */
export function previousWindow(from: string, to: string): { from: string; to: string } {
  const days = daysInclusive(from, to);
  return { from: addDays(from, -days), to: addDays(from, -1) };
}

export type BucketUnit = 'day' | 'week' | 'month';

export interface Bucket {
  start: string;
  end: string;
  label: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `10 Nov`. */
function dayLabel(day: string): string {
  const [, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}

/** `9 Nov 2026`, the date form the share notice and email use. */
export function longDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/**
 * The chart's buckets: one per day up to 31 days, 7-day blocks from `from`
 * up to 183 days, otherwise calendar months clipped to the range. The last
 * block may be shorter; the buckets always cover the range exactly.
 */
export function bucketsFor(from: string, to: string): { unit: BucketUnit; items: Bucket[] } {
  const days = daysInclusive(from, to);
  const unit: BucketUnit = days <= 31 ? 'day' : days <= 183 ? 'week' : 'month';
  const items: Bucket[] = [];

  if (unit === 'month') {
    let start = from;
    while (start <= to) {
      const [y, m] = start.split('-').map(Number);
      const monthEnd = fromUtc(new Date(Date.UTC(y, m, 0)));
      const end = monthEnd < to ? monthEnd : to;
      items.push({ start, end, label: `${MONTHS[m - 1]} ${y}` });
      start = addDays(end, 1);
    }
    return { unit, items };
  }

  const step = unit === 'day' ? 1 : 7;
  for (let start = from; start <= to; start = addDays(start, step)) {
    const last = addDays(start, step - 1);
    const end = last < to ? last : to;
    items.push({
      start,
      end,
      label: unit === 'day' ? dayLabel(start) : `${dayLabel(start)}–${dayLabel(end)}`,
    });
  }
  return { unit, items };
}

/** The longest run of consecutive days in `days` that lies inside the range. */
export function longestRun(days: Iterable<string>, from: string, to: string): number {
  const inRange = [...new Set([...days].map((d) => String(d).slice(0, 10)))]
    .filter((d) => d >= from && d <= to)
    .sort();
  let best = 0;
  let run = 0;
  let previous: string | null = null;
  for (const day of inRange) {
    run = previous !== null && addDays(previous, 1) === day ? run + 1 : 1;
    if (run > best) best = run;
    previous = day;
  }
  return best;
}

/** The monthly hours goal scaled to `days` (a month counted as 30 days), in minutes. */
export function rangeGoalMinutes(monthlyHours: number, days: number): number {
  return Math.round((monthlyHours * 60 * days) / 30);
}

/** Monday of the week `day` falls in. */
export function weekStart(day: string): string {
  const weekday = toUtc(day).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

/** Monday-to-Sunday weeks that overlap the range, as their Monday. */
export function weeksOverlapping(from: string, to: string): string[] {
  const out: string[] = [];
  for (let monday = weekStart(from); monday <= to; monday = addDays(monday, 7)) {
    out.push(monday);
  }
  return out;
}

/**
 * One due date in a course's history: `due` was in force until
 * `replacedOn` (the day an approved extension replaced it), or is the
 * current one when `replacedOn` is null.
 */
export interface DueStep {
  due: string;
  replacedOn: string | null;
}

/**
 * Whether the course was overdue on any day of the range.
 *
 * A due date D makes the course overdue from D + 1 until the earliest of:
 * the day it was replaced, the day the course was completed, and `to`. That
 * window must reach into the range. Completing on or before D means it was
 * never overdue for that date.
 */
export function overdueInRange(
  history: readonly DueStep[],
  completionDay: string | null,
  from: string,
  to: string,
): boolean {
  return history.some((step) => {
    const start = addDays(step.due, 1);
    let end = to;
    if (step.replacedOn && step.replacedOn < end) end = step.replacedOn;
    if (completionDay && completionDay < end) end = completionDay;
    return start <= end && end >= from;
  });
}

/**
 * Whether a due date in force fell inside the range while the course was
 * not completed by `to`.
 */
export function dueInRange(
  history: readonly DueStep[],
  completionDay: string | null,
  from: string,
  to: string,
): boolean {
  if (completionDay && completionDay <= to) return false;
  return history.some(
    (step) =>
      step.due >= from &&
      step.due <= to &&
      (step.replacedOn === null || step.replacedOn >= step.due),
  );
}

export type Attention = 'overdue' | 'notPassed' | 'due';

/** What Needs attention lists for a course, most urgent first. */
export function rowAttention(range: { overdue: boolean; notPassed: boolean; due: boolean }): Attention[] {
  const out: Attention[] = [];
  if (range.overdue) out.push('overdue');
  if (range.notPassed) out.push('notPassed');
  if (range.due && !range.overdue) out.push('due');
  return out;
}
