/**
 * The points model, defined once so the learner board, the admin board, the
 * course cards and the points history cannot drift apart.
 *
 * It follows the reference design's rule set (`spectra-lms - updated with
 * feedback`). Three community rules are paid (a post, an answer, a post marked
 * helpful); the reference's fourth, an accepted answer, is NOT built because
 * nothing in the community can trigger it, and a rule nothing can trigger is
 * the screen-that-lies failure §5.2.1 exists to prevent. Every rule below is
 * paid by `LeaderboardRepository.pointEvents()`, which is the ONLY place an
 * event is turned into points.
 *
 * The numbers here are the DEFAULTS. An organization's admin can edit them
 * (0095, `scoring_rule_sets`); a saved version is merged over these by
 * `resolveRules()`, and points are forward-only: an event is priced by the
 * version in force when it was earned.
 *
 * Dating of two rules, so a price change lands on the right events:
 * - an assessment tier (passed, top score, perfect score) is priced at the
 *   moment the learner's BEST tier was reached, not the latest attempt;
 * - `session_attended` is dated by the SESSION date, not the day attendance
 *   was marked.
 *
 * Lessons no longer pay on their own. The reference pays for FINISHING a
 * course, not for each step inside one, and paying both would let a course
 * with many short lessons outscore a harder one with few.
 */
export const POINTS_COURSE_COMPLETED = 100;
export const POINTS_FINISHED_EARLY = 75;
export const POINTS_ASSESSMENT_PASSED = 50;
export const POINTS_TOP_SCORE = 150;
export const POINTS_PERFECT_SCORE = 200;
export const POINTS_FEEDBACK_SUBMITTED = 15;
export const POINTS_SESSION_ATTENDED = 40;
/** Community (0095). Kudos do not pay: a post, tip, resource or discussion does. */
export const POINTS_COMMUNITY_POST = 10;
export const POINTS_COMMUNITY_ANSWER = 15;
export const POINTS_MARKED_HELPFUL = 5;
/** Paying community posts per user per UTC day. */
export const COMMUNITY_POST_DAILY_CAP = 10;
/** Paying community replies per user per UTC day. */
export const COMMUNITY_ANSWER_DAILY_CAP = 20;

/** An admin may set a rule to any whole number in this range. */
export const SCORING_POINTS_MIN = 0;
export const SCORING_POINTS_MAX = 1000;

/** The rule key a manual adjustment carries in the points history. */
export const MANUAL_ADJUSTMENT_KEY = 'manual_adjustment';

/** A passed score at or above this is a top score; 100 is a perfect one. */
export const TOP_SCORE_THRESHOLD = 90;
export const PERFECT_SCORE = 100;

/**
 * An organization's scoring in force: the master switch, and per rule the
 * points and whether it pays. Resolved from a stored version over the defaults
 * by `resolveRules()`, so every reader (the SQL, the course cards, How Points
 * Work) prices from one shape.
 */
export interface ScoringValues {
  gamificationEnabled: boolean;
  points: Record<string, number>;
  enabled: Record<string, boolean>;
}

/** A stored version, as `scoring_rule_sets` holds it. */
export interface StoredRuleSet {
  ruleValues: Record<string, number> | null;
  ruleEnabled: Record<string, boolean> | null;
  gamificationEnabled: boolean;
}

/** One rule whose value or switch differs between two versions. */
export interface ScoringChange {
  key: string;
  activity: string;
  fromPoints: number | null;
  toPoints: number | null;
  fromEnabled: boolean;
  toEnabled: boolean;
}

/**
 * What a rule pays under `values`: 0 when gamification is off or the rule is
 * switched off, else its points. A journey has no fixed value (each path
 * carries its own bonus), so it is never asked here.
 */
export function rulePoints(key: string, values: ScoringValues): number {
  if (!values.gamificationEnabled) return 0;
  if (values.enabled[key] === false) return 0;
  return values.points[key] ?? 0;
}

/**
 * What ONE assessment pays, from the learner's best PASSING score on it.
 *
 * The three score rules are tiers, not a stack: an assessment pays exactly one
 * of them, decided by the best score, so passing at 72% and later re-sitting
 * at 95% upgrades 50 to 150 rather than paying 200. "Passed" means the
 * assessment's OWN pass mark — the same `is_passed` every other screen reads —
 * not a fixed 60%, so a quiz set at 70% cannot pay a 65.
 *
 * The SQL in `LeaderboardRepository` mirrors this with the same constants.
 */
export function assessmentTierPoints(
  bestPassedScore: number,
  values: ScoringValues = DEFAULT_SCORING,
): number {
  if (bestPassedScore >= PERFECT_SCORE) return rulePoints('perfect_score', values);
  if (bestPassedScore >= TOP_SCORE_THRESHOLD) return rulePoints('top_score', values);
  return rulePoints('assessment_passed', values);
}

/**
 * What a single course is worth, and how much of it the learner already holds.
 *
 * The learner is told this BEFORE they finish — "earn 150 points" on a card
 * they have not opened — so it has to be the same rules the leaderboard pays
 * out afterwards, or the card is a promise the board does not keep.
 *
 * `totalPoints` is the GUARANTEED figure: completion, the early bonus while it
 * can still be won, and the pass rate for each assessment. A top or perfect
 * score pays more than that, which is why `maxPoints` exists and why
 * `totalPoints` is raised to `earnedPoints` once a high score has been banked
 * — "230 of 150 earned" would read as a bug.
 *
 * The guaranteed and maximum figures use the rules in force NOW. Points are
 * forward-only, so what was already EARNED must come from the learner's real
 * point events (`earnedActual`), priced when they happened; without it the
 * earned figure is derived from `values`, which is only right for an
 * organization that has never edited its rules.
 */
export interface CourseReward {
  /** Course completion, or attendance for a session's training. */
  completionPoints: number;
  /** The early bonus, when it is earned or still winnable; else 0. */
  earlyPoints: number;
  assessmentCount: number;
  perAssessmentMin: number;
  perAssessmentMax: number;
  totalPoints: number;
  maxPoints: number;
  earnedPoints: number;
  remainingPoints: number;
}

export function courseReward(
  input: {
    /** A session's companion training pays attendance, never completion. */
    isSession: boolean;
    /** An approved external certification pays nothing — see POINTS_NOTES. */
    isExternal: boolean;
    complete: boolean;
    assessmentCount: number;
    /** Best passing score per passed assessment of this course. */
    bestPassedScores: number[];
    earnedEarly: boolean;
    earlyWinnable: boolean;
    /** Points this learner's own events for the course actually paid. */
    earnedActual?: number;
  },
  values: ScoringValues = DEFAULT_SCORING,
): CourseReward {
  const passMin = rulePoints('assessment_passed', values);
  const passMax = Math.max(
    passMin,
    rulePoints('top_score', values),
    rulePoints('perfect_score', values),
  );

  if (input.isExternal) {
    return {
      completionPoints: 0, earlyPoints: 0, assessmentCount: 0,
      perAssessmentMin: passMin, perAssessmentMax: passMax,
      totalPoints: 0, maxPoints: 0, earnedPoints: 0, remainingPoints: 0,
    };
  }

  const completionPoints = input.isSession
    ? rulePoints('session_attended', values)
    : rulePoints('course_completed', values);
  const earlyValue = rulePoints('finished_early', values);
  const earlyPoints =
    !input.isSession && (input.earnedEarly || input.earlyWinnable) ? earlyValue : 0;
  const assessmentCount = input.isSession ? 0 : input.assessmentCount;

  const base = completionPoints + earlyPoints;
  const derivedEarned =
    (input.complete ? completionPoints : 0) +
    (input.earnedEarly && !input.isSession ? earlyValue : 0) +
    input.bestPassedScores.reduce((sum, score) => sum + assessmentTierPoints(score, values), 0);
  const earnedPoints = input.earnedActual ?? derivedEarned;

  const totalPoints = Math.max(base + assessmentCount * passMin, earnedPoints);
  const maxPoints = Math.max(base + assessmentCount * passMax, earnedPoints);

  return {
    completionPoints,
    earlyPoints,
    assessmentCount,
    perAssessmentMin: passMin,
    perAssessmentMax: passMax,
    totalPoints,
    maxPoints,
    earnedPoints,
    remainingPoints: Math.max(totalPoints - earnedPoints, 0),
  };
}

/**
 * HOW POINTS ARE EARNED, as a list a learner can read — the "How Points
 * Work" tab.
 *
 * Catalogue-as-code, built from the SAME constants the board pays out with,
 * never re-typed numbers. A hardcoded table beside a live formula is the
 * screen-that-lies failure, and it is worse here than usual: a learner reading
 * "perfect score +200" and never receiving it stops trusting the board.
 *
 * Order and wording follow the reference. `key` is also the rule name a
 * points-history row carries, so the history can label itself from here.
 *
 * `points` is null where the value is not fixed — a learning path carries its
 * own `points_bonus`, so the row says so instead of naming a number that
 * would be wrong for every path but one.
 */
export interface PointRule {
  key: string;
  activity: string;
  earnedBy: string;
  /** The DEFAULT value, kept under its original name. The live value is the organization's. */
  points: number | null;
  /** Same as `points`; named for what it is where an edited value sits beside it. */
  defaultPoints: number | null;
  /** False where the value is not one number an admin can set (a path's own bonus). */
  pointsEditable: boolean;
  /** Printed where a number cannot be. */
  pointsLabel?: string;
  note?: string;
}

type RuleSeed = Omit<PointRule, 'defaultPoints' | 'pointsEditable'>;

const seed = (rule: RuleSeed): PointRule => ({
  ...rule,
  defaultPoints: rule.points,
  pointsEditable: rule.points !== null,
});

export const POINT_RULES: readonly PointRule[] = ([
  {
    key: 'course_completed',
    activity: 'Course completed',
    earnedBy: 'Finish every lesson of a course assigned to you or one you added yourself.',
    points: POINTS_COURSE_COMPLETED,
  },
  {
    key: 'assessment_passed',
    activity: 'Assessment passed',
    earnedBy: `Pass an assessment with a best score below ${TOP_SCORE_THRESHOLD}%.`,
    points: POINTS_ASSESSMENT_PASSED,
    note: 'Passing means reaching the pass mark the assessment sets.',
  },
  {
    key: 'top_score',
    activity: `Top score (${TOP_SCORE_THRESHOLD}%+)`,
    earnedBy: `Pass an assessment with a best score of ${TOP_SCORE_THRESHOLD}% or more, short of ${PERFECT_SCORE}%.`,
    points: POINTS_TOP_SCORE,
  },
  {
    key: 'perfect_score',
    activity: `Perfect score (${PERFECT_SCORE}%)`,
    earnedBy: `Score a perfect ${PERFECT_SCORE}% on an assessment.`,
    points: POINTS_PERFECT_SCORE,
    note: 'An assessment pays ONE of the three score rules, decided by your best score. Re-sitting to a higher band upgrades it; re-sitting in the same band pays nothing more.',
  },
  {
    key: 'feedback_submitted',
    activity: 'Feedback submitted',
    earnedBy: 'Submit feedback on a course you finished or a session you attended.',
    points: POINTS_FEEDBACK_SUBMITTED,
    note: 'Once per course or session. Editing your answer later pays nothing more.',
  },
  {
    key: 'finished_early',
    activity: 'Finished early',
    earnedBy: 'Complete a course before its due date.',
    points: POINTS_FINISHED_EARLY,
    note: 'Paid on top of Course completed.',
  },
  {
    key: 'session_attended',
    activity: 'Session attended',
    earnedBy: 'Be marked present at a live session once your trainer completes it.',
    points: POINTS_SESSION_ATTENDED,
    note: 'Late and partial attendance count, as they do for the training itself.',
  },
  {
    key: 'community_post',
    activity: 'Community post',
    earnedBy: 'Start a post, tip, resource or discussion in the Learning Community.',
    points: POINTS_COMMUNITY_POST,
    note: `Up to ${COMMUNITY_POST_DAILY_CAP} paying posts a day. Kudos and removed posts do not pay.`,
  },
  {
    key: 'community_answer',
    activity: 'Community answer',
    earnedBy: "Reply to a colleague's post in the Learning Community.",
    points: POINTS_COMMUNITY_ANSWER,
    note: `Up to ${COMMUNITY_ANSWER_DAILY_CAP} paying replies a day. A reply on your own post does not pay.`,
  },
  {
    key: 'marked_helpful',
    activity: 'Marked helpful',
    earnedBy: 'A colleague marks your community post as helpful.',
    points: POINTS_MARKED_HELPFUL,
    note: 'Reacting to your own post does not pay.',
  },
  {
    key: 'journey_completed',
    activity: 'Learning path completed',
    earnedBy: 'Finish every required step of a learning path.',
    points: null,
    pointsLabel: 'set per path',
    note: 'Each path carries its own bonus, because a three-course path and a twelve-course path are not worth the same.',
  },
] satisfies RuleSeed[]).map(seed);

/** What the board does NOT pay for, stated because learners ask. */
export const POINTS_NOTES: readonly string[] = [
  'Points are all-time. The monthly board is the same rules counted over this month only.',
  'An approved external certification adds to your courses and hours, but not to your points — it was earned outside this platform.',
  'Only active learners appear on the board.',
  'Points already earned keep the value they were earned at.',
];

/**
 * Today's defaults as a `ScoringValues`: every rule on, gamification on, the
 * constants above. What an organization that has never saved is paid.
 */
export const DEFAULT_SCORING: ScoringValues = {
  gamificationEnabled: true,
  points: Object.fromEntries(
    POINT_RULES.filter((r) => r.defaultPoints !== null).map((r) => [r.key, r.defaultPoints as number]),
  ),
  enabled: Object.fromEntries(POINT_RULES.map((r) => [r.key, true])),
};

/**
 * The rules that did not exist before 0095. They paid nothing when those
 * events happened, so an event dated before an organization's launch version
 * (the version 0095 gives every existing organization) keeps paying 0.
 */
export const RULES_ADDED_IN_0095: readonly string[] = [
  'community_post',
  'community_answer',
  'marked_helpful',
];

/**
 * LEGACY defaults: what was in force before 0095. Today's defaults for the
 * original rules and 0 for the rules added in 0095. Used for events that
 * predate an organization's first version; an organization with no version at
 * all was created after 0095, so all its activity is post-launch and takes
 * `DEFAULT_SCORING`. `LeaderboardRepository` mirrors this in SQL.
 */
export const LEGACY_DEFAULT_POINTS: Record<string, number> = Object.fromEntries(
  Object.entries(DEFAULT_SCORING.points).map(([key, points]) => [
    key,
    RULES_ADDED_IN_0095.includes(key) ? 0 : points,
  ]),
);

/**
 * A stored version merged over the defaults. A rule added after the version
 * was saved has no stored value, so it falls back to its default and stays
 * switched on; a stored key that is no longer a rule is dropped.
 */
export function resolveRules(set: StoredRuleSet | null | undefined): ScoringValues {
  if (!set) return { ...DEFAULT_SCORING, points: { ...DEFAULT_SCORING.points }, enabled: { ...DEFAULT_SCORING.enabled } };
  const points: Record<string, number> = {};
  const enabled: Record<string, boolean> = {};
  for (const rule of POINT_RULES) {
    const stored = set.ruleValues?.[rule.key];
    if (rule.defaultPoints !== null) {
      points[rule.key] = Number.isInteger(stored) ? (stored as number) : rule.defaultPoints;
    }
    const on = set.ruleEnabled?.[rule.key];
    enabled[rule.key] = typeof on === 'boolean' ? on : true;
  }
  return { gamificationEnabled: set.gamificationEnabled !== false, points, enabled };
}

/**
 * The rules whose points or switch differ between two resolved versions, in
 * catalogue order. The gamification switch is not a rule and is reported by
 * the caller. A path's own bonus is never compared (it has no stored value).
 */
export function diffScoring(prev: ScoringValues, next: ScoringValues): ScoringChange[] {
  const changes: ScoringChange[] = [];
  for (const rule of POINT_RULES) {
    if (!rule.pointsEditable) continue;
    const fromPoints = prev.points[rule.key] ?? null;
    const toPoints = next.points[rule.key] ?? null;
    const fromEnabled = prev.enabled[rule.key] !== false;
    const toEnabled = next.enabled[rule.key] !== false;
    if (fromPoints === toPoints && fromEnabled === toEnabled) continue;
    changes.push({ key: rule.key, activity: rule.activity, fromPoints, toPoints, fromEnabled, toEnabled });
  }
  return changes;
}


