/**
 * Custom course completion rules (0108, brief 2026-12-11 item 6).
 *
 * Stored on `courses.completion_rule` as JSON; NULL keeps the default rule
 * every course has always had (every active lesson complete AND every active
 * assessment passed), with no change in behaviour.
 *
 *   {
 *     "lessons":     "all" | { "percent": 1-100 },        // default "all"
 *     "assessments": "all" | [ { "assessment_id": 12, "min_score": 70 }, ... ]
 *   }
 *
 *   lessons      "all" — every active lesson in an active module; or at least
 *                `percent` of them, rounded up (80% of 7 lessons = 6).
 *   assessments  "all" (the default when omitted) — every ACTIVE assessment of
 *                the course passed. A list — each named assessment reached
 *                `min_score` percent (best attempt), or simply passed when
 *                `min_score` is omitted. `[]` — no assessment is required.
 *                A listed assessment that is later deactivated or deleted no
 *                longer gates completion (it cannot be taken).
 *
 * A course with no active lessons never completes, by any rule — the same
 * `no_lessons` answer the default rule gives.
 *
 * WHEN A RULE CHANGES, IT APPLIES TO NEW COMPLETIONS ONLY (plan decision
 * 2026-12-11). Completion under a rule is RECORDED (`course_completions`,
 * by_rule) at the moment it happens, and on every rule change the learners
 * complete under the OLD definition are recorded first — so no completion is
 * ever revoked by tightening a rule, and a learner who meets a loosened rule
 * completes at their next lesson or assessment.
 */

export interface AssessmentRequirement {
  assessment_id: number;
  /** Best-attempt percentage needed; omitted = a passing attempt. */
  min_score?: number;
}

export interface CompletionRule {
  lessons: 'all' | { percent: number };
  assessments: 'all' | AssessmentRequirement[];
}

/** Thrown for a malformed rule; the caller maps it to 422. */
export class CompletionRuleError extends Error {}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/**
 * Validates and normalises an admin-supplied rule. `null` stays null (the
 * default rule). Unknown keys are refused rather than ignored, so a typo
 * cannot silently produce a weaker rule than the admin meant.
 */
export function normaliseCompletionRule(input: unknown): CompletionRule | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new CompletionRuleError('completion_rule must be an object or null');
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== 'lessons' && key !== 'assessments') {
      throw new CompletionRuleError(`completion_rule has an unknown key: ${key}`);
    }
  }

  let lessons: CompletionRule['lessons'] = 'all';
  if (raw.lessons !== undefined && raw.lessons !== 'all') {
    const l = raw.lessons as Record<string, unknown> | null;
    if (!l || typeof l !== 'object' || Array.isArray(l) || !isInt(l.percent) || l.percent < 1 || l.percent > 100
      || Object.keys(l).some((k) => k !== 'percent')) {
      throw new CompletionRuleError('completion_rule.lessons must be "all" or { "percent": 1-100 }');
    }
    lessons = l.percent === 100 ? 'all' : { percent: l.percent };
  }

  let assessments: CompletionRule['assessments'] = 'all';
  if (raw.assessments !== undefined && raw.assessments !== 'all') {
    if (!Array.isArray(raw.assessments)) {
      throw new CompletionRuleError('completion_rule.assessments must be "all" or a list');
    }
    if (raw.assessments.length > 50) {
      throw new CompletionRuleError('completion_rule.assessments can name at most 50 assessments');
    }
    const seen = new Set<number>();
    assessments = raw.assessments.map((item) => {
      const a = item as Record<string, unknown> | null;
      if (!a || typeof a !== 'object' || Array.isArray(a) || !isInt(a.assessment_id)
        || Object.keys(a).some((k) => k !== 'assessment_id' && k !== 'min_score')) {
        throw new CompletionRuleError('each completion_rule.assessments item must be { "assessment_id": id, "min_score"?: 0-100 }');
      }
      if (a.min_score !== undefined && a.min_score !== null && (!isInt(a.min_score) || a.min_score < 0 || a.min_score > 100)) {
        throw new CompletionRuleError('min_score must be a whole percentage from 0 to 100');
      }
      if (seen.has(a.assessment_id)) {
        throw new CompletionRuleError(`assessment ${a.assessment_id} is listed twice`);
      }
      seen.add(a.assessment_id);
      return a.min_score === undefined || a.min_score === null
        ? { assessment_id: a.assessment_id }
        : { assessment_id: a.assessment_id, min_score: a.min_score };
    });
  }

  return { lessons, assessments };
}

/** Assessment ids a rule names (to check they belong to the course). */
export function ruleAssessmentIds(rule: CompletionRule | null): number[] {
  return rule && Array.isArray(rule.assessments) ? rule.assessments.map((a) => a.assessment_id) : [];
}

/** Lessons a learner must complete under this rule, out of `total`. */
export function lessonsRequired(rule: CompletionRule | null, total: number): number {
  if (!rule || rule.lessons === 'all') return total;
  return Math.ceil((total * rule.lessons.percent) / 100);
}

export interface AssessmentFact {
  id: number;
  isActive: boolean;
  bestScore: number | null;
  passed: boolean;
}

export interface RuleFacts {
  totalLessons: number;
  completedLessons: number;
  /** Every assessment of the course with this learner's best result. */
  assessments: AssessmentFact[];
}

export type RuleShortfall = 'no_lessons' | 'incomplete' | 'assessment_not_passed';

/** Null when the rule is met; otherwise why not. */
export function ruleShortfall(rule: CompletionRule, f: RuleFacts): RuleShortfall | null {
  if (f.totalLessons === 0) return 'no_lessons';
  if (f.completedLessons < lessonsRequired(rule, f.totalLessons)) return 'incomplete';

  if (rule.assessments === 'all') {
    const unpassed = f.assessments.some((a) => a.isActive && !a.passed);
    return unpassed ? 'assessment_not_passed' : null;
  }
  const byId = new Map(f.assessments.map((a) => [a.id, a]));
  for (const req of rule.assessments) {
    const a = byId.get(req.assessment_id);
    if (!a || !a.isActive) continue; // retired or deleted: no longer gates
    const met = req.min_score === undefined
      ? a.passed
      : a.bestScore !== null && a.bestScore >= req.min_score;
    if (!met) return 'assessment_not_passed';
  }
  return null;
}

/**
 * A rule as STORED on `courses.completion_rule`, for readers: a value that no
 * longer validates reads as the default rule (null) rather than failing the
 * screen.
 */
export function storedCompletionRule(raw: unknown): CompletionRule | null {
  try {
    return normaliseCompletionRule(raw ?? null);
  } catch {
    return null;
  }
}

/**
 * A rule for a duplicated course (0113): each named assessment is replaced
 * by its copy. A requirement whose assessment has no copy (it was deleted
 * from the original) is dropped; it no longer gated the original either.
 */
export function remapRuleAssessments(
  rule: CompletionRule | null,
  copies: ReadonlyMap<number, number>,
): CompletionRule | null {
  if (!rule) return null;
  if (!Array.isArray(rule.assessments)) return { ...rule };
  return {
    lessons: rule.lessons,
    assessments: rule.assessments.flatMap((req) => {
      const id = copies.get(req.assessment_id);
      if (id === undefined) return [];
      return [req.min_score === undefined ? { assessment_id: id } : { assessment_id: id, min_score: req.min_score }];
    }),
  };
}
