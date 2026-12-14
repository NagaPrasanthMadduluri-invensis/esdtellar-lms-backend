import { LearningHoursService } from './learning-hours.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as any;

/** One SCORM package nobody has paid for yet, worth 30 minutes, reported 45. */
const scormOpen = {
  course_id: 5,
  learning_type: 'course',
  total_time: 'PT45M',
  declared_minutes: 30,
  credited_by_lesson: false,
  updated_day: '2026-12-03',
};

function make(over: Record<string, any> = {}) {
  const repo = {
    learnerMinutesByDay: jest.fn().mockResolvedValue([
      { day: '2026-12-01', course_id: 4, learning_type: 'course', minutes: 20 },
      { day: '2026-12-02', course_id: 9, learning_type: 'session', minutes: 60 },
    ]),
    learnerScormByCourse: jest.fn().mockResolvedValue([scormOpen]),
    learnerMinutesByPeriodAndType: jest.fn().mockResolvedValue([
      { period: '2026-12-01', learning_type: 'course', minutes: 20 },
      { period: '2026-12-01', learning_type: 'session', minutes: 60 },
    ]),
    learnerScormByType: jest.fn().mockResolvedValue([
      { learning_type: 'course', total_time: 'PT45M', declared_minutes: 30, credited_by_lesson: false, updated_at: '2026-12-03 10:00:00+05:30' },
    ]),
    minutesByUserInWindow: jest.fn().mockResolvedValue([
      { user_id: 1, minutes: 80, all_time: 500 },
      { user_id: 2, minutes: 0, all_time: 10 },
    ]),
    scormTimes: jest.fn().mockResolvedValue([
      { user_id: 1, total_time: 'PT45M', declared_minutes: 30, credited_by_lesson: false, updated_at: '2026-12-03 10:00:00+05:30' },
      { user_id: 2, total_time: 'PT10M', declared_minutes: null, credited_by_lesson: false, updated_at: '2026-11-03 10:00:00+05:30' },
      { user_id: 2, total_time: 'PT50M', declared_minutes: 50, credited_by_lesson: true, updated_at: '2026-12-03 10:00:00+05:30' },
    ]),
    ...over,
  } as any;
  return { svc: new LearningHoursService(repo), repo };
}

describe('LearningHoursService.learnerMinutesInWindow (0100)', () => {
  it('returns lesson rows and the uncredited SCORM residual, capped, on its day', async () => {
    const { svc, repo } = make();
    const rows = await svc.learnerMinutesInWindow(scope, 3, '2026-12-01', '2026-12-09');
    expect(repo.learnerMinutesByDay).toHaveBeenCalledWith(scope, 3, '2026-12-01', '2026-12-09');
    expect(rows).toEqual([
      { day: '2026-12-01', courseId: 4, type: 'course', source: 'lesson', minutes: 20 },
      { day: '2026-12-02', courseId: 9, type: 'session', source: 'lesson', minutes: 60 },
      { day: '2026-12-03', courseId: 5, type: 'course', source: 'scorm', minutes: 30 },
    ]);
  });

  it('marks an imported companion (history import, 0128): still minutes, flagged so it is never a learning day', async () => {
    const { svc } = make({
      learnerMinutesByDay: jest.fn().mockResolvedValue([
        { day: '2026-12-01', course_id: 4, learning_type: 'course', minutes: 20, imported: false },
        { day: '2026-12-02', course_id: 12, learning_type: 'course', minutes: 90, imported: true },
      ]),
      learnerScormByCourse: jest.fn().mockResolvedValue([]),
    });
    const rows = await svc.learnerMinutesInWindow(scope, 3, '2026-12-01', '2026-12-09');
    expect(rows).toEqual([
      { day: '2026-12-01', courseId: 4, type: 'course', source: 'lesson', minutes: 20 },
      { day: '2026-12-02', courseId: 12, type: 'course', source: 'lesson', minutes: 90, imported: true },
    ]);
  });

  it('learnerHoursByPeriod passes excludeImported through (the weekly goal asks for it)', async () => {
    const byPeriod = jest.fn().mockResolvedValue([]);
    const { svc } = make({ learnerMinutesByPeriodAndType: byPeriod, learnerScormByType: jest.fn().mockResolvedValue([]) });
    await svc.learnerHoursByPeriod(scope, 3, 'week', { excludeImported: true });
    expect(byPeriod).toHaveBeenCalledWith(scope, 3, 'week', { excludeImported: true });
    await svc.learnerHoursByPeriod(scope, 3, 'month');
    expect(byPeriod).toHaveBeenLastCalledWith(scope, 3, 'month', {});
  });

  it('skips a SCORM row a lesson completion already paid for', async () => {
    const { svc } = make({
      learnerScormByCourse: jest.fn().mockResolvedValue([{ ...scormOpen, credited_by_lesson: true }]),
    });
    const rows = await svc.learnerMinutesInWindow(scope, 3, '2026-12-01', '2026-12-09');
    expect(rows.some((r) => r.source === 'scorm')).toBe(false);
  });

  it('leaves out SCORM time last updated outside the window', async () => {
    const { svc } = make();
    const rows = await svc.learnerMinutesInWindow(scope, 3, '2026-12-04', '2026-12-09');
    expect(rows.some((r) => r.source === 'scorm')).toBe(false);
  });

  it('sums to the Learning Hours monthly total for the same month', async () => {
    const { svc } = make();
    const window = await svc.learnerMinutesInWindow(scope, 3, '2026-12-01', '2026-12-31');
    const months = await svc.learnerHoursByPeriod(scope, 3, 'month');
    const windowSum = window.reduce((a, r) => a + r.minutes, 0);
    expect(windowSum).toBe(110);
    expect(months.find((m) => m.period === '2026-12-01')?.total).toBe(windowSum);
  });
});

describe('LearningHoursService.minutesByUserInRange (0100, window only since 0101)', () => {
  it('adds the uncredited SCORM residual in the window, reading the window only', async () => {
    const { svc, repo } = make({
      minutesByUserInWindowOnly: jest.fn().mockResolvedValue([{ user_id: 1, minutes: 80 }]),
    });
    const totals = await svc.minutesByUserInRange(scope, '2026-12-01', '2026-12-09');
    expect(repo.minutesByUserInWindowOnly).toHaveBeenCalledWith(scope, '2026-12-01', '2026-12-09');
    expect(repo.scormTimes).toHaveBeenCalledWith(scope, { window: { from: '2026-12-01', to: '2026-12-09' } });
    // The all-time aggregate is no longer read for the comparison.
    expect(repo.minutesByUserInWindow).not.toHaveBeenCalled();
    expect(totals.get(1)).toBe(110);
    // Residual outside the window and a credited row count nothing.
    expect(totals.get(2)).toBeUndefined();
  });
});

describe('LearningHoursService India day of a SCORM update (2026-12-09)', () => {
  it('counts an update at 00:30 India time (19:00 UTC the day before) on the India day', async () => {
    const { svc } = make({
      minutesByUserInWindowOnly: jest.fn().mockResolvedValue([]),
      scormTimes: jest.fn().mockResolvedValue([
        { user_id: 1, total_time: 'PT45M', declared_minutes: 30, credited_by_lesson: false, updated_at: '2026-12-09T19:00:00.000000Z' },
      ]),
    });
    expect((await svc.minutesByUserInRange(scope, '2026-12-10', '2026-12-10')).get(1)).toBe(30);
    expect((await svc.minutesByUserInRange(scope, '2026-12-09', '2026-12-09')).get(1)).toBeUndefined();
  });
});

describe('LearningHoursService.learnerAllTimeMinutes (0101)', () => {
  it('is one learner\'s lesson minutes plus their uncredited SCORM residual, capped', async () => {
    const { svc, repo } = make({
      learnerAllTimeMinutes: jest.fn().mockResolvedValue({ minutes: 500 }),
      scormTimes: jest.fn().mockResolvedValue([
        { user_id: 1, total_time: 'PT45M', declared_minutes: 30, credited_by_lesson: false, updated_at: '2026-12-03 10:00:00+05:30' },
        { user_id: 1, total_time: 'PT50M', declared_minutes: 50, credited_by_lesson: true, updated_at: '2026-12-03 10:00:00+05:30' },
      ]),
    });
    expect(await svc.learnerAllTimeMinutes(scope, 1)).toBe(530);
    expect(repo.learnerAllTimeMinutes).toHaveBeenCalledWith(scope, 1);
    expect(repo.scormTimes).toHaveBeenCalledWith(scope, { userId: 1 });
  });

  it('equals the Learning Hours all-time figure for the same learner', async () => {
    const scormRows = [
      { user_id: 1, total_time: 'PT45M', declared_minutes: 30, credited_by_lesson: false, updated_at: '2026-12-03 10:00:00+05:30' },
      { user_id: 2, total_time: 'PT10M', declared_minutes: null, credited_by_lesson: false, updated_at: '2026-11-03 10:00:00+05:30' },
    ];
    const { svc } = make({
      learnerAllTimeMinutes: jest.fn().mockResolvedValue({ minutes: 500 }),
      // The SQL narrows by user; the mock does the same.
      scormTimes: jest.fn((_s: unknown, only: { userId?: number } = {}) =>
        Promise.resolve(scormRows.filter((r) => only.userId === undefined || r.user_id === only.userId)),
      ),
    });
    const hoursPage = (await svc.scormMinutes(scope)).get(1)!.all + 500;
    expect(await svc.learnerAllTimeMinutes(scope, 1)).toBe(hoursPage);
  });

  it('is 0 for a learner with no rows', async () => {
    const { svc } = make({
      learnerAllTimeMinutes: jest.fn().mockResolvedValue(null),
      scormTimes: jest.fn().mockResolvedValue([]),
    });
    expect(await svc.learnerAllTimeMinutes(scope, 9)).toBe(0);
  });
});
