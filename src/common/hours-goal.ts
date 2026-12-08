/**
 * Learning goals (0099): the organisation's yearly hours goal and a learner's
 * own weekly goal. One file, so every screen derives the monthly figure the
 * same way.
 *
 * The organisation goal is stored per YEAR because that is how the owner asked
 * for it ("learning hours goal of the organisation in this year"). Everything
 * that was measured monthly before keeps measuring monthly, against
 * `yearly / 12`. Unset means 120 hours a year, the 10 hours a month every
 * screen used before the setting existed, so nothing moves for an organisation
 * that never opens the field.
 */
// 120 h a year = the 10 h a month every screen used before 0099.
export const DEFAULT_YEARLY_HOURS_GOAL = 120;
export const YEARLY_HOURS_GOAL_MIN = 1;
export const YEARLY_HOURS_GOAL_MAX = 2000;

/** The effective yearly goal: the stored value, or the default. */
export function yearlyGoal(stored: number | null | undefined): number {
  const n = Number(stored);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_YEARLY_HOURS_GOAL;
}

/** The monthly goal every monthly figure is measured against, one decimal. */
export function monthlyGoalFromYearly(stored: number | null | undefined): number {
  return Math.round((yearlyGoal(stored) / 12) * 10) / 10;
}

/**
 * A learner's weekly goal choices, in minutes. The same four the reference
 * dialog offers; "No weekly goal" is null. 120 is the recommended one.
 */
export const WEEKLY_GOAL_OPTIONS = [30, 60, 120, 180] as const;
export const RECOMMENDED_WEEKLY_GOAL = 120;

export function isWeeklyGoalOption(value: unknown): boolean {
  return (WEEKLY_GOAL_OPTIONS as readonly number[]).includes(Number(value));
}

/**
 * The current week, Monday to Sunday, as `YYYY-MM-DD` bounds [start, end).
 * Built from the date's local parts, the convention `learning-hours/periods.ts`
 * uses for every other bucket.
 */
export function weekBounds(now: Date): { start: string; end: string } {
  const day = (now.getDay() + 6) % 7; // Monday = 0
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7);
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { start: iso(start), end: iso(end) };
}

/**
 * The weekly pace that matches the organisation's yearly goal (owner,
 * 2026-12-08): yearly hours over 52 weeks, in minutes, rounded to 5 and at
 * least 5. 30 h a year is 35 min a week. Null when the organisation set no
 * goal: the 120 h default is not a target anyone chose, so it is never offered.
 */
export function orgWeeklyPaceMinutes(stored: number | null | undefined): number | null {
  const n = Number(stored);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(5, Math.round((n * 60) / 52 / 5) * 5);
}

/** A weekly goal a learner may save: one of the four, or the org pace. */
export function isAllowedWeeklyGoal(value: unknown, orgPace: number | null): boolean {
  return isWeeklyGoalOption(value) || (orgPace !== null && Number(value) === orgPace);
}

/** Hours either side of an even pace that still count as "on track". */
export const YEAR_ON_TRACK_BAND_HOURS = 1;

export type YearGoalStatus = 'reached' | 'ahead' | 'on_track' | 'behind';

/**
 * Where a learner stands against the organisation's yearly goal, January to
 * December, compared with an even pace through the year.
 * - `expected_hours`: what an even pace would have reached by today.
 * - `catch_up_minutes_per_week`: when behind, the weekly time that reaches the
 *   goal by 31 December from here (rounded up to 5 min).
 * - `projected_date`: at the learner's own pace so far, the day they reach it
 *   (null when they have no hours yet, or it falls after this year).
 */
export function yearGoalProgress(goalHours: number, hours: number, now: Date) {
  const year = now.getFullYear();
  const start = new Date(year, 0, 1);
  const end = new Date(year + 1, 0, 1);
  const dayMs = 86_400_000;
  const daysInYear = Math.round((end.getTime() - start.getTime()) / dayMs);
  const today = new Date(year, now.getMonth(), now.getDate());
  const elapsedDays = Math.round((today.getTime() - start.getTime()) / dayMs) + 1;
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const expected = (goalHours * elapsedDays) / daysInYear;
  const diff = hours - expected;
  const status: YearGoalStatus =
    hours >= goalHours ? 'reached'
      : diff > YEAR_ON_TRACK_BAND_HOURS ? 'ahead'
        : diff < -YEAR_ON_TRACK_BAND_HOURS ? 'behind'
          : 'on_track';
  const weeksLeft = Math.max(1, (daysInYear - elapsedDays + 1) / 7);
  const catchUp = status === 'behind'
    ? Math.ceil((((goalHours - hours) * 60) / weeksLeft) / 5) * 5
    : null;
  let projected: string | null = null;
  if (status !== 'reached' && hours > 0) {
    const daysNeeded = Math.ceil(((goalHours - hours) / hours) * elapsedDays);
    const at = new Date(year, now.getMonth(), now.getDate() + daysNeeded);
    if (at.getFullYear() === year) {
      projected = `${year}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
    }
  }
  return {
    year,
    goal_hours: goalHours,
    hours: r1(hours),
    expected_hours: r1(expected),
    pct: Math.min(100, Math.round((hours / goalHours) * 100)),
    expected_pct: Math.min(100, Math.round((expected / goalHours) * 100)),
    status,
    diff_hours: r1(Math.abs(diff)),
    catch_up_minutes_per_week: catchUp,
    projected_date: projected,
  };
}
