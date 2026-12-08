import { courseStatus, courseSummary, remainingMinutes } from './course-status';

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
