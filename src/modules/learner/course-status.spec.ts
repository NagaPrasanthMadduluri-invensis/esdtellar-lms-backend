import { cardPoints, cardState, courseProgressPct, courseStatus, courseSummary, lessonsProgressPct, remainingMinutes } from './course-status';

describe('courseStatus (audit X1/X2)', () => {
  it('is failed, never completed, when lessons are done but the assessment is not passed', () => {
    expect(courseStatus({ pct: 100, hasAssessment: true, hasPassed: false })).toBe('failed');
  });
  it('is completed at 100% with a pass or no assessment', () => {
    expect(courseStatus({ pct: 100, hasAssessment: true, hasPassed: true })).toBe('completed');
    expect(courseStatus({ pct: 100, hasAssessment: false, hasPassed: null })).toBe('completed');
  });
  it('stays in progress at 100% while the assessment is untried', () => {
    expect(courseStatus({ pct: 100, hasAssessment: true, hasPassed: null })).toBe('in-progress');
  });
  it('is in progress below 100% even with a failed attempt', () => {
    expect(courseStatus({ pct: 60, hasAssessment: true, hasPassed: false })).toBe('in-progress');
    expect(courseStatus({ pct: 0, hasAssessment: false, hasPassed: null })).toBe('assigned');
  });
});

describe('courseSummary', () => {
  const today = '2026-12-03';
  it('counts sessions apart from courses and rates completion over courses only', () => {
    const s = courseSummary(
      [
        { status: 'completed' },
        { status: 'failed', dueDate: '2026-11-01' },
        { status: 'in-progress', dueDate: '2026-11-22' },
        { status: 'assigned', dueDate: '2027-01-01' },
        { status: 'completed', isSession: true },
        { status: 'assigned', isSession: true },
      ],
      today,
    );
    expect(s).toEqual({
      courses: 4, sessions: 2, notStarted: 1, inProgress: 1, completed: 1, failed: 1,
      overdue: 2, completionRate: 25,
    });
  });
  it('says null, not 0%, when nothing is assigned', () => {
    expect(courseSummary([], today).completionRate).toBeNull();
  });
});

describe('remainingMinutes', () => {
  it('counts a started SCORM lesson only for the part not yet done', () => {
    // 40-minute course, one SCORM lesson 38% through: 40 - 15.2 = 24.8 -> 25.
    expect(remainingMinutes({ total_minutes: 40, completed_minutes: 0, scorm_partial_minutes: 15.2 })).toBe(25);
  });
  it('is the full length with no progress, and 0 when done', () => {
    expect(remainingMinutes({ total_minutes: 40, completed_minutes: 0, scorm_partial_minutes: 0 })).toBe(40);
    expect(remainingMinutes({ total_minutes: '40', completed_minutes: '40' })).toBe(0);
  });
  it('never goes below 0 and reads strings from the driver', () => {
    expect(remainingMinutes({ total_minutes: '30', completed_minutes: '25', scorm_partial_minutes: '9' })).toBe(0);
    expect(remainingMinutes({ total_minutes: null })).toBe(0);
  });
});

describe('cardState: one state per card, first match wins (owner brief 2026-12-08)', () => {
  const today = '2026-12-08';
  const base = { status: 'in-progress' as const, locked: false, dueDate: '2026-12-20', today, pct: 38 };
  it('completed beats everything, even a past due date or a lock', () => {
    expect(cardState({ ...base, status: 'completed', pct: 100, dueDate: '2026-11-01', locked: true })).toBe('completed');
  });
  it('locked beats overdue, assessment and progress', () => {
    expect(cardState({ ...base, locked: true, dueDate: '2026-12-01', pct: 100, status: 'failed' })).toBe('locked');
  });
  it('overdue beats assessment_pending: overdue with every lesson done is still overdue', () => {
    expect(cardState({ ...base, dueDate: '2026-12-07', pct: 100 })).toBe('overdue');
  });
  it('due today is not overdue (India day)', () => {
    expect(cardState({ ...base, dueDate: today })).toBe('in_progress');
  });
  it('assessment_pending for lessons done, untried or failed; then in_progress; then not_started', () => {
    expect(cardState({ ...base, pct: 100 })).toBe('assessment_pending');
    expect(cardState({ ...base, pct: 100, status: 'failed' })).toBe('assessment_pending');
    expect(cardState({ ...base })).toBe('in_progress');
    expect(cardState({ ...base, status: 'assigned', pct: 0 })).toBe('not_started');
    expect(cardState({ ...base, status: 'assigned', pct: 0, dueDate: null })).toBe('not_started');
  });
});

describe('cardPoints: base + bonus while it can still be won', () => {
  const reward = { totalPoints: 175, earlyPoints: 75, earnedPoints: 0 };
  it('splits base and bonus, with the bonus date', () => {
    expect(cardPoints(reward, { complete: false, locked: false, bonusBy: '2027-01-21', today: '2026-12-08' }))
      .toEqual({ basePoints: 100, bonusPoints: 75, bonusEligible: true, bonusBy: '2027-01-21', earnedPoints: 0 });
  });
  it('no bonus when locked, past the bonus date, complete, or worth nothing', () => {
    for (const o of [
      { complete: false, locked: true, bonusBy: '2027-01-21' },
      { complete: false, locked: false, bonusBy: '2026-12-07' },
      { complete: true, locked: false, bonusBy: '2027-01-21' },
    ]) {
      expect(cardPoints(reward, { ...o, today: '2026-12-08' })).toMatchObject({ bonusEligible: false, bonusPoints: 0, bonusBy: null });
    }
    expect(cardPoints({ totalPoints: 100, earlyPoints: 0, earnedPoints: 0 }, { complete: false, locked: false, bonusBy: '2027-01-21', today: '2026-12-08' }).bonusEligible).toBe(false);
  });
});

describe('courseProgressPct: the final assessment is one more step (owner, 2026-12-08)', () => {
  const pct = (o: Partial<Parameters<typeof courseProgressPct>[0]>) =>
    courseProgressPct({ total: 4, done: 0, partial: 0, hasAssessment: true, hasPassed: null, ...o });

  it('4 of 4 lessons with the assessment untried reads 80%, not 100%', () => {
    expect(pct({ done: 4 })).toBe(80);
  });
  it('a missed attempt still reads 80%', () => {
    expect(pct({ done: 4, hasPassed: false })).toBe(80);
  });
  it('only a pass makes 100%', () => {
    expect(pct({ done: 4, hasPassed: true })).toBe(100);
  });
  it('counts lessons and partial SCORM over lessons + 1', () => {
    expect(pct({ done: 2 })).toBe(40);
    expect(pct({ done: 1, partial: 0.5 })).toBe(30);
  });
  it('without an assessment it is the lessons figure', () => {
    expect(pct({ done: 4, hasAssessment: false })).toBe(100);
    expect(pct({ done: 2, hasAssessment: false })).toBe(50);
    expect(lessonsProgressPct(4, 4, 0)).toBe(100);
    expect(lessonsProgressPct(100, 99, 0.99)).toBe(99);
  });
  it('an assessment-only course is 0 until passed', () => {
    expect(pct({ total: 0, done: 0 })).toBe(0);
    expect(pct({ total: 0, done: 0, hasPassed: true })).toBe(100);
  });
});

describe('courseStatus with a custom completion rule (0108)', () => {
  it('a recorded rule completion is completed whatever the percentage', () => {
    expect(courseStatus({ pct: 80, hasAssessment: false, hasPassed: null, hasRule: true, completionRecorded: true })).toBe('completed');
  });
  it('a course with a rule and no recorded completion is not completed at 100%', () => {
    expect(courseStatus({ pct: 100, hasAssessment: false, hasPassed: null, hasRule: true })).toBe('in-progress');
    expect(courseStatus({ pct: 40, hasAssessment: false, hasPassed: null, hasRule: true })).toBe('in-progress');
  });
  it('no rule: unchanged', () => {
    expect(courseStatus({ pct: 100, hasAssessment: false, hasPassed: null })).toBe('completed');
  });
});

