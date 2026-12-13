import { APP_TIME_ZONE } from '@/tz';
/**
 * The Learner Home achievement celebration (owner request 2026-12-03).
 *
 * Which notifications celebrate, and the milestone ladders for the three
 * achievements that are measured rather than awarded: points, the learning
 * streak and the leaderboard tier. Plain data plus pure helpers, so the
 * ladders are tested without a database.
 */

/** Notification types Learner Home celebrates. Everything else stays a plain bell row. */
export const CELEBRATION_TYPES = [
  'course_completed',
  'badge_earned',
  'certificate_issued',
  'skill_gained',
  'points_milestone',
  'streak_milestone',
  'leaderboard_best',
] as const;

export const POINT_MILESTONES = [100, 250, 500, 1000, 2500, 5000, 10000] as const;
export const STREAK_MILESTONES = [3, 7, 14, 30, 60, 100] as const;

/**
 * How far back every daily streak looks, in days. One constant for Home, My
 * progress, the milestones and the admin board, so they agree, and well past
 * the last milestone: a 60-day window once capped every streak at 60 and made
 * the 100-day milestone unreachable (fixed 2026-12-13). A streak longer than
 * this shows as this many days.
 */
export const STREAK_LOOKBACK_DAYS = 400;
/** Leaderboard tiers, a personal best each: top 10, top 3, then #1. */
export const RANK_TIERS = [10, 3, 1] as const;

export type MilestoneKind = 'points' | 'streak' | 'rank';

/** Every rung of a ladder the value has reached (ranks: every tier the rank is inside). */
export function milestonesReached(kind: MilestoneKind, value: number | null): number[] {
  if (value === null || !Number.isFinite(value) || value <= 0) return [];
  if (kind === 'rank') return RANK_TIERS.filter((t) => value <= t);
  const ladder = kind === 'points' ? POINT_MILESTONES : STREAK_MILESTONES;
  return ladder.filter((t) => value >= t);
}

/**
 * The time zone a learning day is counted in (owner, 2026-12-08). Every
 * customer is in India today, and the streak used to cut the day at midnight
 * UTC (5:30 am IST), so a lesson at 1 am counted for the day before. The
 * TypeScript alias of APP_TIME_ZONE: the "today" below reads it, and SQL
 * buckets activity into the same India days through `indiaDaySql`
 * (database/india-time.ts), so Home, milestones and the admin board agree.
 */
export const LEARNING_DAY_TIME_ZONE = APP_TIME_ZONE;

/** `YYYY-MM-DD` of an instant, in the learning-day time zone. */
export function learningDay(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: LEARNING_DAY_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(at);
}

/** The day before a `YYYY-MM-DD` day. */
function dayBefore(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/**
 * Consecutive days with activity, ending today or yesterday (a streak is not
 * broken until a whole day is missed). The same rule as Home's streak tile
 * (`LearnerService.dashboard`), over `YYYY-MM-DD` day strings already
 * bucketed in `LEARNING_DAY_TIME_ZONE`.
 */
export function streakFromDays(days: Iterable<string>, today: Date = new Date()): number {
  const active = new Set([...days].map((d) => String(d).slice(0, 10)));
  let cursor = learningDay(today);
  if (!active.has(cursor)) cursor = dayBefore(cursor);
  let streak = 0;
  while (active.has(cursor)) {
    streak += 1;
    cursor = dayBefore(cursor);
  }
  return streak;
}

/** Whether there is activity on today's learning day (Home: "Done for today"). */
export function learnedToday(days: Iterable<string>, today: Date = new Date()): boolean {
  const t = learningDay(today);
  for (const d of days) if (String(d).slice(0, 10) === t) return true;
  return false;
}

/** The words for a milestone notification. */
export function milestoneText(kind: MilestoneKind, value: number): { title: string; body: string; link: string } {
  if (kind === 'points') {
    return { title: `${value.toLocaleString('en')} points reached`, body: 'Every course, assessment and session adds up.', link: '/leaderboard' };
  }
  if (kind === 'streak') {
    return { title: `${value}-day learning streak`, body: `You have learned ${value} days in a row. Keep it going.`, link: '/dashboard' };
  }
  return {
    title: value === 1 ? 'You are #1 on the leaderboard' : `You reached the top ${value}`,
    body: value === 1 ? 'Nobody in your organization has more points.' : `A new personal best on the leaderboard.`,
    link: '/leaderboard',
  };
}
