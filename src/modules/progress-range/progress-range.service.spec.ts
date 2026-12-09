import { UnprocessableEntityException } from '@nestjs/common';

import { today } from '@/modules/learning-hours/periods';

import {
  dueHistoryOf,
  ProgressRangeService,
  sessionStatus,
} from './progress-range.service';
import { addDays } from './range';

const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
const TODAY = today();
const d = (n: number) => addDays(TODAY, n);
// Timestamps as the API sends them (ISO `…Z`); 08:15 UTC is 13:45 the same India day.
const ts = (n: number) => `${d(n)}T08:15:20.123456Z`;

/** A `GET /learner/courses` row, as LearnerService.courses gives it. */
const courseRow = (o: {
  enrollmentId: number;
  courseId: number;
  name: string;
  assigned: number;
  completed?: number;
  due?: number;
  pct?: number;
  assessments?: number;
}) => ({
  enrollmentId: o.enrollmentId,
  assignedAt: ts(o.assigned),
  dueDate: o.due === undefined ? null : d(o.due),
  completedAt: o.completed === undefined ? null : ts(o.completed),
  status: o.completed === undefined ? 'in-progress' : 'completed',
  progressPct: o.completed === undefined ? (o.pct ?? 40) : 100,
  assessmentCount: o.assessments ?? 0,
  bestScore: null,
  passingScore: 70,
  course: { id: o.courseId, name: o.name },
});

const facts = (o: Partial<Record<string, unknown>> & { enrollment_id: number; course_id: number; assigned: number }) => ({
  assigned_day: d(o.assigned),
  total_lessons: 4,
  lessons_done_by_to: 2,
  has_scorm: false,
  worked: false,
  best_in_range: null,
  passed_in_range: false,
  failed_in_range: false,
  passed_by_to: false,
  scorm_best_in_range: null,
  due_history: null,
  path_title: null,
  ...o,
});

function make(over: { orgGoalSet?: boolean } = {}) {
  const courses = [
    // Completed inside the range, with a pass in it.
    courseRow({ enrollmentId: 1, courseId: 11, name: 'Cloud', assigned: -50, completed: -4, assessments: 1 }),
    // Open, its due date passed inside the range, and failed in it.
    courseRow({ enrollmentId: 2, courseId: 12, name: 'Safety', assigned: -40, due: -3, assessments: 1 }),
    // Completed long before the range: not in it at all.
    courseRow({ enrollmentId: 3, courseId: 13, name: 'Old', assigned: -100, completed: -70 }),
    // SCORM, in progress.
    courseRow({ enrollmentId: 4, courseId: 14, name: 'Leading', assigned: -20, pct: 50 }),
  ];
  const repository = {
    learnerAndOrg: jest.fn().mockResolvedValue({ id: 77, name: 'Asha Rao', department: 'Finance', organization: 'Northstar' }),
    courseRangeFacts: jest.fn().mockResolvedValue([
      facts({ enrollment_id: 1, course_id: 11, assigned: -50, worked: true, best_in_range: 90, passed_in_range: true, passed_by_to: true, lessons_done_by_to: 4, path_title: 'Cloud Starter' }),
      facts({ enrollment_id: 2, course_id: 12, assigned: -40, worked: true, best_in_range: 20, failed_in_range: true }),
      facts({ enrollment_id: 3, course_id: 13, assigned: -100, lessons_done_by_to: 4 }),
      facts({ enrollment_id: 4, course_id: 14, assigned: -20, has_scorm: true, scorm_best_in_range: 64 }),
    ]),
    certificatesIssued: jest.fn().mockResolvedValue(1),
    skillsGained: jest.fn().mockResolvedValue([{ name: 'Cloud basics', course_id: 11, course_title: 'Cloud', earned_at: ts(-4) }]),
    skillsOfCourses: jest.fn().mockResolvedValue([{ course_id: 12, name: 'Hazard spotting' }]),
    journeySteps: jest.fn().mockResolvedValue([
      { journey_id: 7, title: 'Cloud Starter', assigned_at: ts(-45), completed_at: null, course_id: 11, course_name: 'Cloud', sort_order: 1 },
      { journey_id: 7, title: 'Cloud Starter', assigned_at: ts(-45), completed_at: null, course_id: 16, course_name: 'Cloud Security', sort_order: 2 },
    ]),
    sessionsInRange: jest.fn().mockResolvedValue([
      { id: 41, title: 'IT Consulting', date: d(-5), end_date: null, session_type: 'Virtual', trainer: 'M P', attendance_status: 'present', course_id: 99 },
    ]),
    engagementDays: jest.fn().mockResolvedValue([{ day: d(-5), active_seconds: 3600 }]),
    learnerProfiles: jest.fn().mockResolvedValue([
      { id: 77, first_name: 'Asha', last_name: 'Rao', department: 'Finance' },
      { id: 78, first_name: 'Ravi', last_name: 'K', department: 'Finance' },
      { id: 79, first_name: 'Neha', last_name: 'P', department: 'Sales' },
    ]),
  } as any;
  const learner = {
    courses: jest.fn().mockResolvedValue({ courses }),
    streakNow: jest.fn().mockResolvedValue({ current: 2, learnedToday: false }),
    weeklyGoal: jest.fn().mockResolvedValue({ goal_minutes: 30, minutes_this_week: 10 }),
    orgGoal: jest.fn().mockResolvedValue({ monthly: 10, yearly: 120, year: 2026, is_set: over.orgGoalSet ?? true, weekly_pace_minutes: 138 }),
  } as any;
  const hours = {
    learnerMinutesInWindow: jest.fn().mockResolvedValue([
      { day: d(-40), courseId: 11, type: 'course', source: 'lesson', minutes: 20 },
      { day: d(-20), courseId: 11, type: 'course', source: 'lesson', minutes: 25.4 },
      { day: d(-19), courseId: 11, type: 'course', source: 'lesson', minutes: 10 },
      { day: d(-12), courseId: 14, type: 'path', source: 'scorm', minutes: 30 },
      { day: d(-5), courseId: 99, type: 'session', source: 'lesson', minutes: 45 },
    ]),
    minutesByUserInRange: jest.fn().mockResolvedValue(
      new Map([
        [77, 110],
        [78, 200],
        [79, 0],
      ]),
    ),
    learnerAllTimeMinutes: jest.fn().mockResolvedValue(900),
  } as any;
  return { svc: new ProgressRangeService(repository, learner, hours), repository, learner, hours };
}

describe('ProgressRangeService.build', () => {
  const from = d(-29);

  it('returns only courses in the range, and tiles equal to the sums over the rows', async () => {
    const { svc } = make();
    const p = await svc.build(scope, 77, from, TODAY, 'self');
    expect(p.courses.map((c) => c.course.id)).toEqual([11, 12, 14]);
    const rows = p.courses.map((c) => c.range);
    expect(p.tiles.completed).toBe(rows.filter((r) => r.completed).length);
    expect(p.tiles.total).toBe(rows.filter((r) => r.active).length);
    expect(p.tiles.inProgress).toBe(rows.filter((r) => r.inProgress).length);
    expect(p.tiles.overdue).toBe(rows.filter((r) => r.overdue).length);
    expect(p.tiles.notPassed).toBe(rows.filter((r) => r.notPassed).length);
    expect(p.tiles).toMatchObject({ completed: 1, total: 3, overdue: 1, notPassed: 1, avgScore: 58, bestScore: 90, certificates: 1 });
    const safety = p.courses.find((c) => c.course.id === 12)!;
    expect(safety.range.attention).toEqual(['overdue', 'notPassed']);
    expect(p.courses.find((c) => c.course.id === 14)!.range.score).toEqual({ value: 64, kind: 'interactive', passMark: null, passed: null });
    expect(p.courses.find((c) => c.course.id === 11)!.range.pathTitle).toBe('Cloud Starter');
  });

  it('keeps minutes in the range only, and every split adds up to the total', async () => {
    const { svc, hours } = make();
    const p = await svc.build(scope, 77, from, TODAY, 'self');
    expect(p.hours.minutes).toBe(25 + 10 + 30 + 45);
    expect(p.tiles.learningMinutes).toBe(p.hours.minutes);
    expect(p.tiles.daysLearned).toBe(4);
    expect(p.hours.previous.minutes).toBe(20);
    expect(p.hours.allTimeMinutes).toBe(900);
    // All time is read for this learner only; the comparison for the window only (0101).
    expect(hours.learnerAllTimeMinutes).toHaveBeenCalledWith(scope, 77);
    expect(hours.minutesByUserInRange).toHaveBeenCalledWith(scope, from, TODAY);
    const { lessons, scorm, sessions } = p.hours.byKind;
    expect(lessons + scorm + sessions).toBe(p.hours.minutes);
    expect(p.hours.buckets.items.reduce((a, b) => a + b.minutes, 0)).toBe(p.hours.minutes);
    expect(p.hours.buckets.unit).toBe('day');
    expect(p.sessions).toEqual([
      { id: 41, name: 'IT Consulting', date: d(-5), type: 'virtual', trainer: 'M P', status: 'attended', minutes: 45 },
    ]);
    expect(p.streak).toEqual({ current: 2, longestInRange: 2, learnedToday: false });
  });

  it('scales the goal to the range, and is null when the organization set none', async () => {
    const set = await make().svc.build(scope, 77, from, TODAY, 'self');
    expect(set.hours.goal).toEqual({ monthlyHours: 10, rangeMinutes: 600, pct: Math.round((110 / 600) * 100) });
    const unset = await make({ orgGoalSet: false }).svc.build(scope, 77, from, TODAY, 'self');
    expect(unset.hours.goal).toBeNull();
    expect(unset.hours.buckets.items.every((b) => b.goalMinutes === null)).toBe(true);
  });

  it('names department peers only on the learner\'s own view', async () => {
    const { svc } = make();
    const own = await svc.build(scope, 77, from, TODAY, 'self');
    expect(own.hours.dept).toMatchObject({ name: 'Finance', rank: 2, of: 2, avgMinutes: 155 });
    expect(own.hours.dept.peers?.map((p) => p.name)).toEqual(['Ravi K', 'Asha Rao']);
    const manager = await svc.build(scope, 77, from, TODAY, 'manager');
    expect(manager.hours.dept.peers).toBeNull();
    expect(manager.hours.org.find((o) => o.isYourDept)).toMatchObject({ dept: 'Finance', total: 2 });
  });

  it('gives SCORM pctAtEnd as null with its reason for a past range', async () => {
    const { svc } = make();
    const p = await svc.build(scope, 77, d(-30), d(-1), 'self');
    expect(p.courses.find((c) => c.course.id === 14)!.range.pctAtEnd).toBeNull();
    expect(p.courses.find((c) => c.course.id === 11)!.range.pctAtEnd).toBe(100);
    expect(p.courses.find((c) => c.course.id === 12)!.range.pctAtEnd).toBe(40);
    expect(Object.keys(p.notAvailable).sort()).toEqual(['dueDateEdits', 'lockHistory', 'pctAtEnd']);
  });

  it('uses the current figure when the range ends today', async () => {
    const p = await make().svc.build(scope, 77, from, TODAY, 'self');
    expect(p.courses.find((c) => c.course.id === 14)!.range.pctAtEnd).toBe(50);
    expect(p.notAvailable).toEqual({ dueDateEdits: expect.any(String) });
  });

  it('builds paths, skills and the weekly goal for the range', async () => {
    const p = await make().svc.build(scope, 77, from, TODAY, 'self');
    expect(p.paths).toEqual([
      { id: 7, title: 'Cloud Starter', courseCount: 2, completedCount: 1, pctAtEnd: 50, pctMade: 50, nextStep: 'Cloud Security', assignedAt: d(-45), status: 'in_progress' },
    ]);
    expect(p.skills.gained).toEqual([{ name: 'Cloud basics', courseId: 11, courseTitle: 'Cloud', earnedAt: ts(-4) }]);
    expect(p.skills.learning).toEqual([{ name: 'Hazard spotting', courseId: 12, courseTitle: 'Safety' }]);
    expect(p.skills.gaps).toBeNull();
    expect(p.goals.weekly.goalMinutes).toBe(30);
    expect(p.goals.weekly.weeks).toBeGreaterThanOrEqual(5);
  });
});

describe('ProgressRangeService.resolve', () => {
  it('answers a refused range with 422, its code and the field', () => {
    const { svc } = make();
    try {
      svc.resolve(d(-3), d(1));
      throw new Error('expected a 422');
    } catch (error) {
      expect(error).toBeInstanceOf(UnprocessableEntityException);
      expect((error as UnprocessableEntityException).getResponse()).toMatchObject({
        code: 'RANGE_FUTURE',
        errors: { to: expect.any(String) },
      });
    }
  });

  it('defaults to the last 30 days', () => {
    expect(make().svc.resolve(undefined, undefined)).toEqual({ from: d(-29), to: TODAY, days: 30 });
  });
});

describe('helpers', () => {
  it('builds the due history from approved extensions then the current date', () => {
    expect(
      dueHistoryOf([{ due: '2026-11-01', decided: '2026-11-03' }, { due: null, decided: '2026-11-04' }], '2026-12-01'),
    ).toEqual([
      { due: '2026-11-01', replacedOn: '2026-11-03' },
      { due: '2026-12-01', replacedOn: null },
    ]);
    expect(dueHistoryOf(null, null)).toEqual([]);
  });

  it('says attended, missed or booked', () => {
    expect(sessionStatus('late', '2026-12-01', '2026-12-09')).toBe('attended');
    expect(sessionStatus('excused', '2026-12-01', '2026-12-09')).toBe('missed');
    expect(sessionStatus(null, '2026-12-01', '2026-12-09')).toBe('missed');
    expect(sessionStatus(null, '2026-12-09', '2026-12-09')).toBe('booked');
  });
});
