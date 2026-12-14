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
  hasRule = false,
  completionRecorded = false,
}: {
  pct: number;
  hasAssessment: boolean;
  hasPassed: boolean | null;
  /** The course has a custom completion rule (0108). */
  hasRule?: boolean;
  /**
   * A completion is recorded for this learner (course_completions, the one
   * definition in course-complete.sql.ts): with or without a certificate.
   */
  completionRecorded?: boolean;
}): CourseStatus {
  // A recorded completion is final (a lesson added later, a rule changed or a
  // certificate switched off never undoes it). With a rule and none recorded
  // the course is not complete, whatever the lesson percentage says (the rule
  // may ask for a score the default rule would not).
  if (completionRecorded) return 'completed';
  const status = defaultStatus(pct, hasAssessment, hasPassed);
  return hasRule && status === 'completed' ? 'in-progress' : status;
}

function defaultStatus(pct: number, hasAssessment: boolean, hasPassed: boolean | null): CourseStatus {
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

/**
 * Minutes of declared content still to do on a course card (owner,
 * 2026-12-08): unfinished lessons count at full length EXCEPT the share of a
 * started SCORM lesson already done (its progress_measure x its minutes), the
 * same partial credit the progress percentage gives. So a 40-minute course at
 * 38% reads "25 min left", not "40 min left". Rounded up to a whole minute;
 * never below 0.
 */
export function remainingMinutes(row: {
  total_minutes: number | string | null;
  completed_minutes?: number | string | null;
  scorm_partial_minutes?: number | string | null;
  video_partial_minutes?: number | string | null;
}): number {
  const total = Number(row.total_minutes ?? 0);
  const done =
    Number(row.completed_minutes ?? 0) +
    Number(row.scorm_partial_minutes ?? 0) +
    Number(row.video_partial_minutes ?? 0);
  return Math.max(0, Math.ceil(total - done - 1e-9));
}

/**
 * The ONE state a My courses card shows (owner brief, 2026-12-08). First
 * match wins, so a card can never say two conflicting things:
 *
 *   completed > locked > overdue > assessment_pending > in_progress > not_started
 *
 * - locked: past an Admin-set due date and not complete (overdue-lock.sql.ts).
 * - overdue: past the DISPLAYED due date, not locked (no Admin-set date).
 * - assessment_pending: every lesson done, the assessment untried OR failed.
 * Days are India days (src/tz.ts).
 */
export type CardState = 'completed' | 'locked' | 'overdue' | 'assessment_pending' | 'in_progress' | 'not_started';

export function cardState({
  status,
  locked,
  dueDate,
  today,
  pct,
}: {
  status: CourseStatus;
  locked: boolean;
  dueDate: string | null;
  today: string;
  pct: number;
}): CardState {
  if (status === 'completed') return 'completed';
  if (locked) return 'locked';
  if (dueDate && dueDate.slice(0, 10) < today) return 'overdue';
  if (pct >= 100) return 'assessment_pending';
  if (pct > 0) return 'in_progress';
  return 'not_started';
}

/**
 * Points for a card: the base the course pays, and the early bonus while it
 * can still be won (finished by `bonusBy`, the stored L&D due date, the
 * rule the leaderboard pays on). No bonus text on a locked card.
 */
export function cardPoints(
  reward: { totalPoints: number; earlyPoints: number; earnedPoints: number },
  { complete, locked, bonusBy, today }: { complete: boolean; locked: boolean; bonusBy: string | null; today: string },
): { basePoints: number; bonusPoints: number; bonusEligible: boolean; bonusBy: string | null; earnedPoints: number } {
  const bonusEligible = !complete && !locked && reward.earlyPoints > 0 && !!bonusBy && bonusBy >= today;
  return {
    basePoints: Math.max(0, reward.totalPoints - reward.earlyPoints),
    bonusPoints: bonusEligible ? reward.earlyPoints : 0,
    bonusEligible,
    bonusBy: bonusEligible ? bonusBy : null,
    earnedPoints: reward.earnedPoints,
  };
}

/**
 * Lessons progress %, counting partial SCORM progress (§0048): `done` whole
 * lessons plus `partial` (the sum of 0..1 progress of started SCORM lessons)
 * over `total`. Capped at 99 until every lesson is complete. This is the
 * figure the status rules read ("every lesson done" is 100): courseStatus and
 * cardState take it as `pct`.
 */
export function lessonsProgressPct(total: number, done: number, partial: number): number {
  if (total <= 0) return 0;
  if (done >= total) return 100;
  const pct = Math.round(((done + Math.max(0, partial)) / total) * 100);
  return Math.max(0, Math.min(pct, 99));
}

/**
 * Course progress % the learner sees (owner, 2026-12-08): the final
 * assessment counts as one more step beside the lessons, so 4 of 4 lessons
 * done with the assessment not yet passed reads 80%, and only a passed
 * assessment makes 100%. A course without an assessment reads its lessons %.
 * Capped at 99 until the course is complete.
 */
export function courseProgressPct({
  total,
  done,
  partial,
  hasAssessment,
  hasPassed,
}: {
  total: number;
  done: number;
  partial: number;
  hasAssessment: boolean;
  hasPassed: boolean | null;
}): number {
  if (!hasAssessment) return lessonsProgressPct(total, done, partial);
  const lessonsDone = total <= 0 || done >= total;
  if (lessonsDone && hasPassed === true) return 100;
  const steps = Math.max(0, total) + 1;
  const got = Math.min(done, Math.max(0, total)) + (done >= total ? 0 : Math.max(0, partial));
  const pct = Math.round((got / steps) * 100);
  return Math.max(0, Math.min(pct, 99));
}
