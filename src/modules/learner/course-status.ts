/**
 * ONE status for a learner's course, and ONE summary of them (learner audit
 * 2026-12-02, finding X1).
 *
 * Home, My Courses and My Progress each decided a course's status their own
 * way. Home never said "failed" and counted live sessions as courses, My
 * Courses left sessions out, and My Progress had its own precedence. The same
 * learner read "5 of 11 completed", "2 completed, 25%" and "4 completed, 36%"
 * on one afternoon. Every screen now calls these two functions.
 *
 * - A course is COMPLETED at 100% when it has no assessment or it has been
 *   passed. Tried and missed is FAILED ("Not passed"); not yet tried is still
 *   IN PROGRESS. Completion points follow the same rule (leaderboard).
 * - A SESSION is not a course in any count. It is counted on its own, so a
 *   screen can say "8 courses · 3 sessions" and mean the same 8 everywhere.
 */
export type CourseStatus = 'assigned' | 'in-progress' | 'completed' | 'failed';

export function courseStatus({
  pct,
  hasAssessment,
  hasPassed,
}: {
  pct: number;
  hasAssessment: boolean;
  hasPassed: boolean | null;
}): CourseStatus {
  if (pct >= 100) {
    if (!hasAssessment || hasPassed === true) return 'completed';
    // Lessons done, assessment not yet passed: failed once they have tried
    // and missed, still in progress while it is untried (owner, 2026-12-03:
    // completion points wait for the pass, so the status does too).
    return hasPassed === false ? 'failed' : 'in-progress';
  }
  if (pct > 0) return 'in-progress';
  return 'assigned';
}

export interface CourseSummary {
  /** Courses assigned, sessions excluded. */
  courses: number;
  /** Booked sessions, counted apart from courses. */
  sessions: number;
  notStarted: number;
  inProgress: number;
  completed: number;
  /** Lessons done but the assessment not passed. */
  failed: number;
  /** Not completed and past the displayed due date. */
  overdue: number;
  /** completed / courses, whole percent; null when nothing is assigned. */
  completionRate: number | null;
}

/** `today` is YYYY-MM-DD in the server's reporting day. */
export function courseSummary(
  items: Array<{ status: CourseStatus; dueDate?: string | null; isSession?: boolean }>,
  today: string,
): CourseSummary {
  const courses = items.filter((i) => !i.isSession);
  const count = (s: CourseStatus) => courses.filter((c) => c.status === s).length;
  const completed = count('completed');
  return {
    courses: courses.length,
    sessions: items.length - courses.length,
    notStarted: count('assigned'),
    inProgress: count('in-progress'),
    completed,
    failed: count('failed'),
    overdue: courses.filter(
      (c) => c.status !== 'completed' && !!c.dueDate && String(c.dueDate).slice(0, 10) < today,
    ).length,
    completionRate: courses.length ? Math.round((completed / courses.length) * 100) : null,
  };
}
