import type { BadgeDefinition } from '@/common/badges';

/**
 * The nudge text for a badge not yet earned, e.g. "Complete 2 more courses".
 *
 * Generic over `metric` rather than one switch case per badge id, because the
 * catalogue states each threshold ONCE (`common/badges.ts`) — a hint that
 * re-typed "3" or "500" here would be exactly the duplicated literal the
 * badges migration removed from `learner.service.ts`.
 */
export function badgeHint(def: BadgeDefinition, currentValue: number): string {
  const remaining = Math.max(def.threshold - currentValue, 0);
  const plural = remaining === 1 ? '' : 's';

  switch (def.metric) {
    case 'completedCourses':
      return `Complete ${remaining} more course${plural}`;
    case 'completedBeforeDue':
      return 'Finish a course before its due date';
    case 'maxAssessmentScore':
      return `Score ${def.threshold}% or higher on any assessment`;
    case 'feedbackCount':
      return `Submit feedback on ${remaining} more course${plural}`;
    case 'points':
      return `Earn ${remaining} more point${remaining === 1 ? '' : 's'}`;
    case 'journeysCompleted':
      return remaining <= 1
        ? 'Complete a learning journey'
        : `Complete ${remaining} learning journeys`;
    default:
      return '';
  }
}

/** Metrics a learner climbs one step at a time; the others are one event. */
const COUNT_METRICS: ReadonlySet<BadgeDefinition['metric']> = new Set([
  'completedCourses',
  'feedbackCount',
  'points',
  'journeysCompleted',
]);

/**
 * How far along the badge's OWN rule the learner is, or null.
 *
 * Learner audit 2026-12-14: the page showed "40% there" toward Perfectionist
 * for a learner with nothing counting toward it. Progress is only given for
 * a badge reached by counting (courses, feedback, points, paths) and only
 * once at least one thing counts. A one-event badge (a score of 90%, a course
 * finished early) has no partial progress: a 40% score is not 40% of a 100%
 * score badge.
 */
export function badgeProgress(
  def: BadgeDefinition,
  currentValue: number,
): { current: number; target: number; pct: number; unit: string } | null {
  if (!COUNT_METRICS.has(def.metric)) return null;
  const current = Math.max(0, Math.floor(Number(currentValue) || 0));
  if (current <= 0) return null;
  const target = def.threshold;
  const units: Record<string, [string, string]> = {
    completedCourses: ['course', 'courses'],
    feedbackCount: ['course', 'courses'],
    points: ['point', 'points'],
    journeysCompleted: ['learning path', 'learning paths'],
  };
  const [one, many] = units[def.metric] ?? ['', ''];
  return {
    current: Math.min(current, target),
    target,
    pct: Math.min(99, Math.floor((Math.min(current, target) / target) * 100)),
    unit: target === 1 ? one : many,
  };
}

/**
 * Which unearned badge to call "next": the one the learner is CLOSEST to by
 * its own rule (highest share of a counting badge already done), ties to
 * catalogue order; with nothing under way, the first unearned badge in
 * catalogue order. Points badges are skipped while points are paused (their
 * progress would reveal the hidden total).
 */
export function pickNextBadge<T extends { id: string } & BadgeDefinition>(
  unearned: readonly T[],
  stats: Record<string, number>,
  options: { pointsPaused?: boolean } = {},
): T | null {
  const candidates = unearned.filter((d) => !(options.pointsPaused && d.metric === 'points'));
  const pool = candidates.length ? candidates : [...unearned];
  let best: T | null = null;
  let bestShare = 0;
  for (const def of pool) {
    const p = badgeProgress(def, stats[def.metric] ?? 0);
    const share = p ? p.current / p.target : 0;
    if (share > bestShare) {
      best = def;
      bestShare = share;
    }
  }
  return best ?? pool[0] ?? null;
}
