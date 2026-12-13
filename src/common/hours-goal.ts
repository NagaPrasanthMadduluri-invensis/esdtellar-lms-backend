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
 * Working weeks in a year: 52 less about six weeks of leave and public
 * holidays (owner, 2026-12-13). The weekly pace is set over these, so a year
 * with normal leave still reaches the goal.
 */
export const WORKING_WEEKS_PER_YEAR = 46;

/**
 * The weekly pace that matches the organisation's yearly goal: yearly hours
 * over 46 working weeks, in minutes, rounded UP to 5 and at least 5. 30 h a
 * year is 40 min a week. Null when the organisation set no goal: the 120 h
 * default is not a target anyone chose, so it is never offered.
 *
 * Owner, 2026-12-13: this pace is REQUIRED, not a suggestion. It is every
 * learner's minimum weekly goal; a learner may aim higher, never lower.
 */
export function orgWeeklyPaceMinutes(stored: number | null | undefined): number | null {
  const n = Number(stored);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(5, Math.ceil((n * 60) / WORKING_WEEKS_PER_YEAR / 5) * 5);
}

/**
 * The weekly goals a learner may choose. Without an organisation goal: the
 * four standard ones. With one: the organisation pace first, then only goals
 * ABOVE it, at least two, so there is always a stretch to aim for.
 */
export function weeklyGoalOptions(orgPace: number | null): number[] {
  if (orgPace === null) return [...WEEKLY_GOAL_OPTIONS];
  const above = [...WEEKLY_GOAL_OPTIONS, 240].filter((v) => v > orgPace);
  const r15 = (v: number) => Math.ceil(v / 15) * 15;
  for (const extra of [r15(orgPace * 1.5), r15(orgPace * 2)]) {
    if (above.length >= 2) break;
    if (extra > orgPace && !above.includes(extra)) above.push(extra);
  }
  return [orgPace, ...above.sort((a, b) => a - b).slice(0, 3)];
}

/**
 * The goal that applies this week: the learner's own choice, lifted to the
 * organisation pace when it is lower or unset. Null only when neither exists.
 */
export function effectiveWeeklyGoal(chosen: number | null, orgPace: number | null): number | null {
  if (orgPace === null) return chosen;
  return chosen !== null && chosen > orgPace ? chosen : orgPace;
}

/** A weekly goal a learner may save: one of `weeklyGoalOptions`, never below the org pace. */
export function isAllowedWeeklyGoal(value: unknown, orgPace: number | null): boolean {
  return weeklyGoalOptions(orgPace).includes(Number(value));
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

export type WeeklyStreakStatus = 'active' | 'paused' | 'none';

/**
 * Weeks in a row on target (owner, 2026-12-13), replacing the daily streak on
 * Home: employees learn around their work, so a week is the fair unit, and a
 * weekend or a day of leave never breaks it.
 *
 * A week counts when its minutes reach `target` (the same minutes the weekly
 * goal counts: lessons, video watched, SCORM time, sessions). With no target
 * at all, any learning counts. The running week adds one once it is met and
 * never breaks the streak while it is still running. ONE missed week pauses
 * the streak (kept, not grown); a SECOND missed week in a row ends it.
 *
 * The target is today's goal applied to past weeks too: a goal history is not
 * stored, and judging old weeks by today's goal is the stricter reading.
 *
 * minutesByWeek: week start (`YYYY-MM-DD`, Monday) to minutes.
 */
export function weeklyStreak(
  minutesByWeek: Map<string, number>,
  target: number | null,
  now: Date,
  maxWeeks = 104,
): { weeks: number; status: WeeklyStreakStatus; this_week_met: boolean; target_minutes: number } {
  const need = target && target > 0 ? target : 1;
  const { start } = weekBounds(now);
  const met = (weekStart: string) => (minutesByWeek.get(weekStart) ?? 0) >= need;
  const back = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number);
    const t = new Date(y, m - 1, d - 7);
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  };
  const thisWeekMet = met(start);
  let weeks = thisWeekMet ? 1 : 0;
  let misses = 0;
  let lastFullMissed = false;
  let cursor = back(start);
  for (let i = 0; i < maxWeeks; i++, cursor = back(cursor)) {
    if (met(cursor)) {
      weeks += 1;
      misses = 0;
    } else {
      if (i === 0) lastFullMissed = true;
      misses += 1;
      if (misses >= 2) break;
    }
  }
  const status: WeeklyStreakStatus =
    weeks === 0 ? 'none' : lastFullMissed && !thisWeekMet ? 'paused' : 'active';
  return { weeks, status, this_week_met: thisWeekMet, target_minutes: need };
}
