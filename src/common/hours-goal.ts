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
