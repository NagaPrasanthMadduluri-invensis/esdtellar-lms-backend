import { readFileSync } from 'fs';
import { join } from 'path';

import {
  DEFAULT_SCORING,
  LEGACY_DEFAULT_POINTS,
  POINT_RULES,
  assessmentTierPoints,
  courseReward,
  diffScoring,
  resolveRules,
  POINTS_ASSESSMENT_PASSED,
  POINTS_COURSE_COMPLETED,
  POINTS_FINISHED_EARLY,
  POINTS_PERFECT_SCORE,
  POINTS_SESSION_ATTENDED,
  POINTS_TOP_SCORE,
} from './points';

describe('assessmentTierPoints', () => {
  it('is a tier, not a stack — one band by best passing score', () => {
    expect(assessmentTierPoints(100)).toBe(POINTS_PERFECT_SCORE);
    expect(assessmentTierPoints(95)).toBe(POINTS_TOP_SCORE);
    expect(assessmentTierPoints(90)).toBe(POINTS_TOP_SCORE);
    expect(assessmentTierPoints(89)).toBe(POINTS_ASSESSMENT_PASSED);
    expect(assessmentTierPoints(60)).toBe(POINTS_ASSESSMENT_PASSED);
  });
});

describe('courseReward', () => {
  const base = {
    isSession: false,
    isExternal: false,
    complete: false,
    assessmentCount: 0,
    bestPassedScores: [] as number[],
    earnedEarly: false,
    earlyWinnable: false,
  };

  it('an external certification pays nothing', () => {
    const r = courseReward({ ...base, isExternal: true, complete: true });
    expect(r).toMatchObject({ totalPoints: 0, maxPoints: 0, earnedPoints: 0, completionPoints: 0 });
  });

  it('a completed plain course pays completion', () => {
    const r = courseReward({ ...base, complete: true });
    expect(r.completionPoints).toBe(POINTS_COURSE_COMPLETED);
    expect(r.earnedPoints).toBe(POINTS_COURSE_COMPLETED);
    expect(r.remainingPoints).toBe(0);
  });

  it('a session training pays attendance, not completion, and carries no assessments', () => {
    const r = courseReward({ ...base, isSession: true, complete: true, assessmentCount: 3 });
    expect(r.completionPoints).toBe(POINTS_SESSION_ATTENDED);
    expect(r.assessmentCount).toBe(0);
    expect(r.earnedPoints).toBe(POINTS_SESSION_ATTENDED);
  });

  it('counts the early bonus while it is still winnable, before it is earned', () => {
    const r = courseReward({ ...base, earlyWinnable: true });
    expect(r.earlyPoints).toBe(POINTS_FINISHED_EARLY);
    expect(r.totalPoints).toBe(POINTS_COURSE_COMPLETED + POINTS_FINISHED_EARLY);
    expect(r.earnedPoints).toBe(0);
  });

  it('raises totalPoints to earnedPoints once a high score is banked', () => {
    const r = courseReward({ ...base, complete: true, assessmentCount: 1, bestPassedScores: [100] });
    // 100 (completion) + 200 (perfect) = 300 earned; total must not read below earned.
    expect(r.earnedPoints).toBe(POINTS_COURSE_COMPLETED + POINTS_PERFECT_SCORE);
    expect(r.totalPoints).toBe(r.earnedPoints);
    expect(r.remainingPoints).toBe(0);
  });
});

describe('resolveRules', () => {
  it('is the defaults when nothing was ever saved', () => {
    expect(resolveRules(null)).toEqual(DEFAULT_SCORING);
    expect(DEFAULT_SCORING.points.course_completed).toBe(100);
    expect(DEFAULT_SCORING.points.community_post).toBe(10);
  });

  it('lets a rule missing from the stored version fall back to its default, switched on', () => {
    const v = resolveRules({
      ruleValues: { course_completed: 120 },
      ruleEnabled: { top_score: false },
      gamificationEnabled: true,
    });
    expect(v.points.course_completed).toBe(120);
    expect(v.points.community_answer).toBe(15);
    expect(v.enabled.top_score).toBe(false);
    expect(v.enabled.community_answer).toBe(true);
  });

  it('drops a stored key that is no longer a rule and never prices a path', () => {
    const v = resolveRules({
      ruleValues: { gone: 5, journey_completed: 9 },
      ruleEnabled: {},
      gamificationEnabled: false,
    });
    expect(v.points.gone).toBeUndefined();
    expect(v.points.journey_completed).toBeUndefined();
    expect(v.gamificationEnabled).toBe(false);
  });

  it('marks the path rule as not editable and gives every other rule a default', () => {
    const path = POINT_RULES.find((r) => r.key === 'journey_completed')!;
    expect(path.pointsEditable).toBe(false);
    expect(POINT_RULES.filter((r) => r.pointsEditable).every((r) => r.defaultPoints !== null)).toBe(true);
  });
});

describe('diffScoring', () => {
  it('reports only the rules whose points or switch changed, in catalogue order', () => {
    const next = resolveRules({
      ruleValues: { course_completed: 120 },
      ruleEnabled: { feedback_submitted: false },
      gamificationEnabled: true,
    });
    const changed = diffScoring(DEFAULT_SCORING, next);
    expect(changed.map((c) => c.key)).toEqual(['course_completed', 'feedback_submitted']);
    expect(changed[0]).toMatchObject({ fromPoints: 100, toPoints: 120, fromEnabled: true, toEnabled: true });
    expect(changed[1]).toMatchObject({ fromEnabled: true, toEnabled: false });
  });

  it('is empty when nothing changed', () => {
    expect(diffScoring(DEFAULT_SCORING, resolveRules(null))).toEqual([]);
  });
});

describe('courseReward with edited rules', () => {
  const base = {
    isSession: false, isExternal: false, complete: false, assessmentCount: 0,
    bestPassedScores: [] as number[], earnedEarly: false, earlyWinnable: false,
  };

  it('uses an edited course_completed value', () => {
    const v = resolveRules({ ruleValues: { course_completed: 120 }, ruleEnabled: {}, gamificationEnabled: true });
    expect(courseReward({ ...base, complete: true }, v).completionPoints).toBe(120);
  });

  it('pays nothing for a disabled rule', () => {
    const v = resolveRules({ ruleValues: {}, ruleEnabled: { course_completed: false }, gamificationEnabled: true });
    const r = courseReward({ ...base, complete: true }, v);
    expect(r.completionPoints).toBe(0);
    expect(r.totalPoints).toBe(0);
  });

  it('pays nothing while gamification is paused', () => {
    const v = resolveRules({ ruleValues: {}, ruleEnabled: {}, gamificationEnabled: false });
    const r = courseReward({ ...base, complete: true, earlyWinnable: true, assessmentCount: 2 }, v);
    expect(r).toMatchObject({ completionPoints: 0, earlyPoints: 0, totalPoints: 0, maxPoints: 0 });
    expect(assessmentTierPoints(100, v)).toBe(0);
  });

  it('takes the earned figure from the learner events when given, not from today values', () => {
    const v = resolveRules({ ruleValues: { course_completed: 120 }, ruleEnabled: {}, gamificationEnabled: true });
    const r = courseReward({ ...base, complete: true, earnedActual: 100 }, v);
    expect(r.earnedPoints).toBe(100);
    expect(r.totalPoints).toBe(120);
    expect(r.remainingPoints).toBe(20);
  });
});

describe('legacy defaults (0095 launch)', () => {
  it('keeps today\'s values for the original rules and pays 0 for the rules added in 0095', () => {
    expect(LEGACY_DEFAULT_POINTS.course_completed).toBe(100);
    expect(LEGACY_DEFAULT_POINTS.session_attended).toBe(40);
    expect(LEGACY_DEFAULT_POINTS.community_post).toBe(0);
    expect(LEGACY_DEFAULT_POINTS.community_answer).toBe(0);
    expect(LEGACY_DEFAULT_POINTS.marked_helpful).toBe(0);
    expect(Object.keys(LEGACY_DEFAULT_POINTS).sort()).toEqual(Object.keys(DEFAULT_SCORING.points).sort());
  });

  it('matches the launch version the migration inserts, so the SQL cannot drift from the catalogue', () => {
    const sqlText = readFileSync(
      join(__dirname, '../../database/migrations/0095_scoring_rules.sql'),
      'utf8',
    );
    const jsons = [...sqlText.matchAll(/'(\{[^']*\})'::jsonb/g)].map((m) => JSON.parse(m[1]));
    const [values, enabled] = jsons;
    expect(values).toEqual(DEFAULT_SCORING.points);
    expect(Object.keys(enabled).sort()).toEqual(Object.keys(DEFAULT_SCORING.enabled).sort());
    expect(Object.values(enabled).every((v) => v === true)).toBe(true);
  });
});
