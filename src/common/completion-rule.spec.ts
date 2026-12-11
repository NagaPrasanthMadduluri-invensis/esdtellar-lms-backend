import {
  CompletionRuleError,
  lessonsRequired,
  normaliseCompletionRule,
  remapRuleAssessments,
  ruleAssessmentIds,
  ruleShortfall,
  type RuleFacts,
} from './completion-rule';

const facts = (over: Partial<RuleFacts> = {}): RuleFacts => ({ totalLessons: 10, completedLessons: 0, assessments: [], ...over });

describe('normaliseCompletionRule', () => {
  it('keeps null as the default rule and fills omitted parts', () => {
    expect(normaliseCompletionRule(null)).toBeNull();
    expect(normaliseCompletionRule({})).toEqual({ lessons: 'all', assessments: 'all' });
    expect(normaliseCompletionRule({ lessons: { percent: 80 } })).toEqual({ lessons: { percent: 80 }, assessments: 'all' });
    expect(normaliseCompletionRule({ lessons: { percent: 100 } })).toEqual({ lessons: 'all', assessments: 'all' });
    expect(normaliseCompletionRule({ assessments: [{ assessment_id: 3, min_score: 70 }, { assessment_id: 4 }] }))
      .toEqual({ lessons: 'all', assessments: [{ assessment_id: 3, min_score: 70 }, { assessment_id: 4 }] });
  });

  it.each([
    ['a list', []],
    ['a string', 'all'],
    ['an unknown key', { lesson: 'all' }],
    ['a zero percent', { lessons: { percent: 0 } }],
    ['a fractional percent', { lessons: { percent: 80.5 } }],
    ['an extra lessons key', { lessons: { percent: 80, min: 1 } }],
    ['assessments not a list', { assessments: { assessment_id: 1 } }],
    ['a bad assessment id', { assessments: [{ assessment_id: 'x' }] }],
    ['a min_score over 100', { assessments: [{ assessment_id: 1, min_score: 101 }] }],
    ['a duplicate assessment', { assessments: [{ assessment_id: 1 }, { assessment_id: 1 }] }],
  ])('refuses %s', (_label, input) => {
    expect(() => normaliseCompletionRule(input)).toThrow(CompletionRuleError);
  });
});

describe('ruleShortfall', () => {
  it('80% of lessons completes at 80%, rounding the requirement up', () => {
    const rule = normaliseCompletionRule({ lessons: { percent: 80 }, assessments: [] })!;
    expect(ruleShortfall(rule, facts({ completedLessons: 7 }))).toBe('incomplete');
    expect(ruleShortfall(rule, facts({ completedLessons: 8 }))).toBeNull();
    expect(lessonsRequired(rule, 7)).toBe(6);
  });

  it('never completes a course with no lessons', () => {
    expect(ruleShortfall(normaliseCompletionRule({ assessments: [] })!, facts({ totalLessons: 0 }))).toBe('no_lessons');
  });

  it('"all" assessments means every active one passed; retired ones do not gate', () => {
    const rule = normaliseCompletionRule({})!;
    const done = { completedLessons: 10 };
    expect(ruleShortfall(rule, facts({ ...done, assessments: [{ id: 1, isActive: true, bestScore: 90, passed: true }, { id: 2, isActive: true, bestScore: null, passed: false }] }))).toBe('assessment_not_passed');
    expect(ruleShortfall(rule, facts({ ...done, assessments: [{ id: 1, isActive: true, bestScore: 90, passed: true }, { id: 2, isActive: false, bestScore: null, passed: false }] }))).toBeNull();
  });

  it('a listed min_score uses the best score; without one, a pass', () => {
    const rule = normaliseCompletionRule({ assessments: [{ assessment_id: 1, min_score: 70 }, { assessment_id: 2 }] })!;
    const done = { completedLessons: 10 };
    const a2 = { id: 2, isActive: true, bestScore: 50, passed: true };
    expect(ruleShortfall(rule, facts({ ...done, assessments: [{ id: 1, isActive: true, bestScore: 69, passed: true }, a2] }))).toBe('assessment_not_passed');
    expect(ruleShortfall(rule, facts({ ...done, assessments: [{ id: 1, isActive: true, bestScore: 70, passed: false }, a2] }))).toBeNull();
    // An assessment not listed does not gate.
    expect(ruleShortfall(rule, facts({ ...done, assessments: [{ id: 1, isActive: true, bestScore: 70, passed: true }, a2, { id: 3, isActive: true, bestScore: null, passed: false }] }))).toBeNull();
    // A listed assessment that was deleted no longer gates.
    expect(ruleShortfall(rule, facts({ ...done, assessments: [a2] }))).toBeNull();
    expect(ruleAssessmentIds(rule)).toEqual([1, 2]);
  });
});

describe('remapRuleAssessments', () => {
  const copies = new Map([[1, 101], [2, 102]]);
  it('points each requirement at the copy, keeping min_score', () => {
    expect(remapRuleAssessments({ lessons: { percent: 80 }, assessments: [{ assessment_id: 1, min_score: 70 }, { assessment_id: 2 }] }, copies))
      .toEqual({ lessons: { percent: 80 }, assessments: [{ assessment_id: 101, min_score: 70 }, { assessment_id: 102 }] });
  });
  it('drops a requirement whose assessment has no copy', () => {
    expect(remapRuleAssessments({ lessons: 'all', assessments: [{ assessment_id: 9 }, { assessment_id: 2 }] }, copies))
      .toEqual({ lessons: 'all', assessments: [{ assessment_id: 102 }] });
  });
  it('keeps "all" and null as they are', () => {
    expect(remapRuleAssessments({ lessons: 'all', assessments: 'all' }, copies)).toEqual({ lessons: 'all', assessments: 'all' });
    expect(remapRuleAssessments(null, copies)).toBeNull();
  });
});
