import { COURSE_STAGES, courseStage, stageMinutes, stageSittings, type CourseStageInput } from './course-stages';

const base: CourseStageInput = {
  status: 'in-progress',
  pct: 38,
  dueDate: '2026-12-20',
  today: '2026-12-08',
  locked: false,
  extension: { pending: false, requestsLeft: 2 },
  bestScore: null,
  passingScore: 70,
  totalMinutes: 40,
  remainingMinutes: 25,
  nextLessonMinutes: null,
};
const stage = (o: Partial<CourseStageInput>) => courseStage({ ...base, ...o });

describe('courseStage (owner 2026-12-08)', () => {
  it('locked: waiting for L&D with the request date, else ask, else contact', () => {
    expect(stage({ locked: true, extension: { pending: true, requestsLeft: 1, pendingSince: '2026-12-07 10:00:00+05:30' } }))
      .toMatchObject({ key: 'waiting', label: 'Waiting for L&D', message: 'Asked on 7 Dec, you can carry on once they reply' });
    expect(stage({ locked: true, extension: { pending: true, requestsLeft: 1 } }).message).toBe('You can carry on once they reply');
    expect(stage({ locked: true })).toMatchObject({ key: 'locked', label: 'Locked', message: 'Past the due date · ask for more time' });
    expect(stage({ locked: true, extension: { pending: false, requestsLeft: 0 } }).message).toBe('Contact your L&D team to reopen it');
  });

  it('overdue beats any encouraging stage; a failed overdue course reads Retake to pass', () => {
    expect(stage({ dueDate: '2026-11-26' })).toMatchObject({ key: 'overdue', label: 'Overdue', message: '12 days late · 25 min to finish' });
    expect(stage({ dueDate: '2026-12-04', status: 'failed', pct: 100, remainingMinutes: 0, bestScore: 20 }))
      .toMatchObject({ key: 'retake', label: 'Retake to pass', message: 'Overdue 4 days · best 20%, you need 70%' });
  });

  it('due within 2 days and not finished: Due soon', () => {
    expect(stage({ dueDate: '2026-12-09' })).toMatchObject({ key: 'dueSoon', message: 'Due tomorrow · 25 min to go' });
    expect(stage({ dueDate: '2026-12-08' }).message).toBe('Due today · 25 min to go');
    expect(stage({ dueDate: '2026-12-10', pct: 100, remainingMinutes: 0 }).message).toBe('Due in 2 days · take the assessment');
    expect(stage({ dueDate: '2026-12-11' }).key).toBe('momentum');
  });

  it('failed, ready, completed', () => {
    expect(stage({ status: 'failed', pct: 100, bestScore: 20 }).message).toBe('Best 20%, you need 70%');
    expect(stage({ pct: 100, remainingMinutes: 0 })).toMatchObject({ key: 'ready', label: 'Ready for the assessment', message: 'Final assessment · 70% to pass' });
    expect(stage({ status: 'completed', pct: 100, bestScore: 85, earnedPoints: 240, dueDate: '2026-11-01' }))
      .toMatchObject({ key: 'done', message: 'Scored 85% · 240 points' });
  });

  it('by % complete, with data-built messages', () => {
    expect(stage({ status: 'assigned', pct: 0, remainingMinutes: 40 })).toMatchObject({ key: 'none', message: '40 min in all · one sitting' });
    expect(stage({ pct: 10, totalMinutes: 60, remainingMinutes: 54, nextLessonMinutes: 12 })).toMatchObject({ key: 'start', message: 'The next lesson takes you to 30%' });
    expect(stage({ pct: 38 })).toMatchObject({ key: 'momentum', label: 'Building momentum', message: 'Next stop: halfway' });
    expect(stage({ pct: 55, remainingMinutes: 18 })).toMatchObject({ key: 'halfway', message: '18 min to go' });
    expect(stage({ pct: 75, remainingMinutes: 10 })).toMatchObject({ key: 'almost', message: 'You can finish in one sitting' });
    expect(stage({ pct: 95 })).toMatchObject({ key: 'final', message: 'One more push to finish' });
  });

  it('every stage has a label, an icon and a tone', () => {
    for (const s of Object.values(COURSE_STAGES)) {
      expect(s.label && s.icon && s.tone).toBeTruthy();
    }
    expect(stageMinutes(70)).toBe('1 h 10 min');
    expect(stageSittings(100)).toBe('about 4 sittings of 30 min');
  });
});
