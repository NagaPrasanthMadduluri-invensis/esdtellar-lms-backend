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
 * Consecutive days with activity, ending today or yesterday (a streak is not
 * broken until a whole day is missed). The same rule as Home's streak tile
 * (`LearnerService.dashboard`), over `YYYY-MM-DD` day strings.
 */
export function streakFromDays(days: Iterable<string>, today: Date = new Date()): number {
  const active = new Set([...days].map((d) => String(d).slice(0, 10)));
  const dayStr = (d: Date) => d.toISOString().slice(0, 10);
  const cursor = new Date(today);
  if (!active.has(dayStr(cursor))) cursor.setUTCDate(cursor.getUTCDate() - 1);
  let streak = 0;
  while (active.has(dayStr(cursor))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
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
