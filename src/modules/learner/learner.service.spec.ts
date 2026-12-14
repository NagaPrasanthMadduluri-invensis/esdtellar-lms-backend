import { STREAK_LOOKBACK_DAYS } from '@/common/achievements';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { assertLessonUnlocked, completedOn, LearnerService, unlockedLessonIds } from './learner.service';
import { resolveRules } from '@/modules/leaderboard/points';
import { BADGE_CATALOGUE } from '@/common/badges';

const row = (id: number, module_id: number, done = false) => ({ id, module_id, progress_status: done ? 'completed' : 'not_started' });

describe('assertLessonUnlocked', () => {
  it('opens the first lesson of the first module', () => {
    expect(() => assertLessonUnlocked([row(1, 10), row(2, 10)], 1, 10)).not.toThrow();
  });

  it('locks a lesson until the previous one in its module is complete', () => {
    expect(() => assertLessonUnlocked([row(1, 10), row(2, 10)], 2, 10)).toThrow(ForbiddenException);
    expect(() => assertLessonUnlocked([row(1, 10, true), row(2, 10)], 2, 10)).not.toThrow();
  });

  it('locks a module\'s first lesson until the previous module is complete', () => {
    const all = [row(1, 10, true), row(2, 10), row(3, 20)];
    expect(() => assertLessonUnlocked(all, 3, 20)).toThrow(/previous module/);
    expect(() => assertLessonUnlocked([row(1, 10, true), row(2, 10, true), row(3, 20)], 3, 20)).not.toThrow();
  });

  it('leaves a lesson outside the live list to the caller', () => {
    expect(() => assertLessonUnlocked([row(1, 10)], 99, 10)).not.toThrow();
  });
});


describe('LearnerService course preview (§10.64)', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
  const lessons = [
    { id: 1, public_id: 'u1', module_id: 10, title: 'One', content_type: 'text', progress_status: 'not_started' },
    { id: 2, public_id: 'u2', module_id: 10, title: 'Two', content_type: 'video', progress_status: 'not_started' },
    { id: 3, public_id: 'u3', module_id: 20, title: 'Three', content_type: 'text', progress_status: 'not_started' },
  ];
  function make(over: Record<string, any> = {}) {
    const repo = {
      findCourseForPreview: jest.fn().mockResolvedValue({ id: 5, name: 'Draft course', is_active: 0 }),
      activeModules: jest.fn().mockResolvedValue([{ id: 10 }, { id: 20 }]),
      lessonsWithStatus: jest.fn().mockResolvedValue(lessons),
      courseAssessments: jest.fn().mockResolvedValue([{ id: 8, attempt_count: 2, best_score: 90 }]),
      findLessonWithModule: jest.fn().mockResolvedValue({ id: 3, public_id: 'u3', module_id: 20, course_id: 5, title: 'Three', content_type: 'text', module_title: 'M2' }),
      lessonResources: jest.fn().mockResolvedValue([]),
      courseResources: jest.fn().mockResolvedValue([
        { id: 4, title: 'Handbook', resource_type: 'pdf', source: 'upload', file_name: 'h.pdf', file_size_bytes: '1200', mime_type: 'application/pdf', url: null },
        { id: 6, title: 'Glossary', resource_type: 'link', source: 'link', file_name: null, file_size_bytes: null, mime_type: null, url: 'https://e.test/g' },
      ]),
      findAssignment: jest.fn(),
      isAssigned: jest.fn(),
      ...over,
    } as any;
    const competencies = { courseSkillsFor: jest.fn().mockResolvedValue([{ skillId: 1, name: 'APIs', earned: true, heldLevel: 2 }]) } as any;
    const journeys = { assertCourseUnlocked: jest.fn() } as any;
    const overdueLock = {
      assertNotLocked: jest.fn(),
      detailFor: jest.fn().mockResolvedValue({ locked: false, storedDueDate: null, extension: { limit: 2, requestsUsed: 0, requestsLeft: 2, pending: false, latestStatus: null, canRequest: false, requests: [] } }),
    } as any;
    const noop = {} as any;
    const svc = new LearnerService(repo, noop, noop, noop, noop, journeys, noop, noop, competencies, overdueLock);
    return { svc, repo, journeys };
  }

  it('opens a draft course with every lesson unlocked, nothing complete and no enrolment', async () => {
    const { svc, repo } = make();
    const r = await svc.previewCourse(scope, 99, 5);
    expect(repo.findAssignment).not.toHaveBeenCalled();
    expect(r.preview).toBe(true);
    expect(r.enrollment).toBeNull();
    expect(r.assessmentsUnlocked).toBe(true);
    expect(r.course).toEqual(expect.objectContaining({ is_active: 0, modules_count: 2, lessons_count: 3 }));
    expect(r.modules.flatMap((m: any) => m.lessons.map((l: any) => l.is_locked))).toEqual([false, false, false]);
    expect(r.assessments[0]).toEqual(expect.objectContaining({ attempt_count: 0, best_score: null, last_attempt: null }));
    expect(r.skills[0]).toEqual(expect.objectContaining({ earned: false, heldLevel: null }));
    // Course-wide files (0110): an upload never carries a URL, a link does.
    expect(repo.courseResources).toHaveBeenCalledWith(5);
    expect(r.course_resources).toEqual([
      { id: 4, title: 'Handbook', resource_type: 'pdf', source: 'upload', file_name: 'h.pdf', file_size_bytes: 1200, mime_type: 'application/pdf', url: null },
      { id: 6, title: 'Glossary', resource_type: 'link', source: 'link', file_name: null, file_size_bytes: null, mime_type: null, url: 'https://e.test/g' },
    ]);
  });

  it('a lesson deep in the course opens in preview with no gate, all available', async () => {
    const { svc, repo, journeys } = make();
    const r = await svc.previewLesson(scope, 99, 3);
    expect(repo.isAssigned).not.toHaveBeenCalled();
    expect(journeys.assertCourseUnlocked).not.toHaveBeenCalled();
    expect(r.preview).toBe(true);
    expect(r.playlist.map((l: any) => l.status)).toEqual(['available', 'available', 'current']);
    expect(r.prev_lesson).toEqual({ id: 'u2', title: 'Two' });
    expect(r.position).toBe(3);
  });

  it('404s a course or lesson outside the admin\'s scope', async () => {
    const { svc } = make({ findCourseForPreview: jest.fn().mockResolvedValue(null), findLessonWithModule: jest.fn().mockResolvedValue(null) });
    await expect(svc.previewCourse(scope, 99, 5)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.previewLesson(scope, 99, 3)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('LearnerService due date (learner audit 2026-12-02)', () => {
  const noop = {} as any;
  const svc = new LearnerService(noop, noop, noop, noop, noop, noop, noop, noop, noop, noop) as any;

  it('shows the due date the admin set on the enrolment first', () => {
    expect(svc.dueDateFor({ assigned_at: '2026-11-01 10:00:00+00', due_date: '2026-11-22 00:00:00+00', session_date: '2026-12-10' }))
      .toBe('2026-11-22');
  });

  it('falls back to the session date, and never invents one (owner 2026-12-08)', () => {
    expect(svc.dueDateFor({ assigned_at: '2026-11-01 10:00:00+00', due_date: null, session_date: '2026-12-10' })).toBe('2026-12-10');
    expect(svc.dueDateFor({ assigned_at: '2026-11-01 10:00:00+00', due_date: null })).toBeNull();
    expect(svc.dueDateFor({ assigned_at: '2026-11-01 10:00:00+00', due_date: '' })).toBeNull();
  });
});

describe('completedOn (completed card date)', () => {
  it('is the later of the last lesson and the first pass', () => {
    expect(completedOn('2026-11-20 10:00:00+00', '2026-11-24 09:00:00+00')).toBe('2026-11-24 09:00:00+00');
    expect(completedOn('2026-11-25 10:00:00+00', '2026-11-24 09:00:00+00')).toBe('2026-11-25 10:00:00+00');
  });
  it('uses whichever exists, and null when neither does', () => {
    expect(completedOn('2026-11-20 10:00:00+00', null)).toBe('2026-11-20 10:00:00+00');
    expect(completedOn(null, '2026-11-24 09:00:00+00')).toBe('2026-11-24 09:00:00+00');
    expect(completedOn(null, undefined)).toBeNull();
  });
});

describe('LearnerService.leaderboard scoring (0095)', () => {
  const scoringOf = (over: object = {}) => ({
    paused: false,
    locked: false,
    lockedAt: null,
    version: 1,
    values: resolveRules({
      ruleValues: { course_completed: 120 },
      ruleEnabled: { top_score: false },
      gamificationEnabled: true,
    }),
    ...over,
  });

  const entry = {
    id: 1, name: 'Asha Rao', publicName: 'Asha R.', hidden: false, firstName: 'Asha', lastName: 'Rao',
    dept: 'QA', avatarUrl: null, lastEarnedAt: null, points: 500, monthPoints: 80, badges: 2,
    passed: 1, attempts: 1, avgScore: 80, coursesMonth: 1, attemptsPerPass: 1, completionPct: 50,
    rank: 1, monthRank: 1,
  };

  function build(scoring: object) {
    const standings = {
      entries: [entry], ranked: [entry], byMonth: [entry],
      recognition: { learnerOfMonth: { id: 1, name: 'Asha Rao', publicName: 'Asha R.', points: 80, badges: 2 }, quickLearner: null, assessmentTopper: null },
      settings: { enabled: true, nameDisplay: 'initial' },
      scoring, hiddenCount: 0,
    };
    const lb = { standings: jest.fn().mockResolvedValue(standings) };
    // Two live paths paying different bonuses: the rule shows the range.
    const repo = { pathBonusRange: jest.fn().mockResolvedValue({ min: 100, max: 200, paths: 2 }) };
    return new LearnerService(repo as never, {} as never, {} as never, lb as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  }

  it('lists only enabled rules with the live points', async () => {
    const res = await build(scoringOf()).leaderboard({} as never, 1);
    const keys = res.pointRules.map((r) => r.key);
    expect(keys).not.toContain('top_score');
    expect(res.pointRules.find((r) => r.key === 'course_completed')?.points).toBe(120);
    const path = res.pointRules.find((r) => r.key === 'journey_completed') as { points: number | null; pointsMin?: number; pointsMax?: number; pointsLabel?: string };
    expect(path.points).toBeNull();
    expect(path).toEqual(expect.objectContaining({ pointsMin: 100, pointsMax: 200, pointsLabel: '100 to 200, set per path' }));
    expect(res.pointNotes).toContain('Points already earned keep the value they were earned at.');
  });

  it('zeroes every points figure and sets the flag while paused', async () => {
    const res = await build(scoringOf({ paused: true })).leaderboard({} as never, 1);
    expect(res.scoring.paused).toBe(true);
    expect(res.me?.allTimePoints).toBe(0);
    expect(res.me?.monthPoints).toBe(0);
    expect(res.allLearners[0].allTimePoints).toBe(0);
    expect(res.podium[0]?.allTimePoints).toBe(0);
    expect(res.privacy.you?.allTimePoints).toBe(0);
    expect((res.recognition.learnerOfMonth as { points: number } | null)?.points).toBe(0);
  });

  it('carries the lock and when it happened', async () => {
    const res = await build(scoringOf({ locked: true, lockedAt: '2026-12-07T10:00:00Z' })).leaderboard({} as never, 1);
    expect(res.scoring).toEqual({ paused: false, locked: true, lockedAt: '2026-12-07T10:00:00Z' });
    expect(res.me?.allTimePoints).toBe(500);
  });
});

describe('LearnerService.achievements next badge while points are paused', () => {
  function build(paused: boolean, earnedIds: string[]) {
    const entry = { id: 1, points: 500 };
    const lb = {
      standings: jest.fn().mockResolvedValue({
        entries: [entry], ranked: [entry], byMonth: [entry],
        settings: { enabled: true, nameDisplay: 'initial' },
        scoring: { paused },
      }),
      history: jest.fn().mockResolvedValue([]),
    };
    const badges = {
      syncFor: jest.fn().mockResolvedValue({ stats: { points: 500, streak: 0, journeysCompleted: 0 } }),
      earnedKeys: jest.fn().mockResolvedValue(new Set(earnedIds)),
    };
    return new LearnerService({} as never, {} as never, {} as never, lb as never, badges as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  }
  // Earn every badge that is not measured in points, so the next one is.
  const nonPoints = BADGE_CATALOGUE.filter((d) => d.metric !== 'points' && d.metric !== 'journeysCompleted').map((d) => d.id);
  const firstPoints = BADGE_CATALOGUE.find((d) => d.metric === 'points')!;

  it('withholds the hint of a points badge', async () => {
    const res = await build(true, nonPoints).achievements({} as never, 1);
    expect(res.nextBadge?.id).toBe(firstPoints.id);
    expect(res.nextBadge?.hint).toBeNull();
    expect(res.nextBadge?.hint_params).toBeNull();
  });

  it('keeps the hint when points are live', async () => {
    const res = await build(false, nonPoints).achievements({} as never, 1);
    expect(res.nextBadge?.id).toBe(firstPoints.id);
    expect(typeof res.nextBadge?.hint).toBe('string');
    expect(res.nextBadge?.hint_params?.metric).toBe('points');
  });
});

describe('LearnerService.streakNow (progress range, 0100)', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const make = (days: string[]) => {
    const repo = { activityDates: jest.fn().mockResolvedValue(days.map((day) => ({ day }))) } as any;
    const noop = {} as any;
    return { svc: new LearnerService(repo, noop, noop, noop, noop, noop, noop, noop, noop, noop), repo };
  };

  it('counts the run ending today, from the dashboard\'s window (STREAK_LOOKBACK_DAYS)', async () => {
    const { svc, repo } = make([day(0), day(-1), day(-2), day(-4)]);
    await expect(svc.streakNow(scope, 9)).resolves.toEqual({ current: 3, learnedToday: true });
    expect(repo.activityDates).toHaveBeenCalledWith(scope, 9, STREAK_LOOKBACK_DAYS);
  });

  it('keeps a run that ended yesterday, with today not yet learned', async () => {
    const { svc } = make([day(-1), day(-2)]);
    await expect(svc.streakNow(scope, 9)).resolves.toEqual({ current: 2, learnedToday: false });
  });

  it('is zero with no activity', async () => {
    const { svc } = make([]);
    await expect(svc.streakNow(scope, 9)).resolves.toEqual({ current: 0, learnedToday: false });
  });
});


describe('unlockedLessonIds (AI tutor search bound)', () => {
  it('lists exactly the lessons assertLessonUnlocked would open', () => {
    const all = [row(1, 10, true), row(2, 10), row(3, 10), row(4, 20)];
    expect(unlockedLessonIds(all)).toEqual([1, 2]);
    expect(unlockedLessonIds([row(1, 10, true), row(2, 10, true), row(4, 20)])).toEqual([1, 2, 4]);
    expect(unlockedLessonIds([])).toEqual([]);
  });
});

describe('LearnerService.lessonAccess (the lesson read and the AI tutor share it)', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
  const lessons = [row(1, 10, true), row(2, 10), row(3, 10)];
  function make(over: Record<string, any> = {}) {
    const repo = {
      findLessonWithModule: jest.fn().mockResolvedValue({ id: 2, module_id: 10, course_id: 5, title: 'Two', content_type: 'text' }),
      isAssigned: jest.fn().mockResolvedValue(true),
      lessonsWithStatus: jest.fn().mockResolvedValue(lessons),
      lessonResources: jest.fn().mockResolvedValue([{ id: 1 }]),
      recordLessonView: jest.fn(),
      ...over,
    } as any;
    const journeys = { assertCourseUnlocked: jest.fn() } as any;
    const overdueLock = { assertNotLocked: jest.fn() } as any;
    const noop = {} as any;
    const svc = new LearnerService(repo, noop, noop, noop, noop, journeys, noop, noop, noop, overdueLock);
    return { svc, repo, journeys, overdueLock };
  }

  it('reads the lesson live-only (D10), checks every gate, writes nothing', async () => {
    const { svc, repo, journeys, overdueLock } = make();
    const r = await svc.lessonAccess(scope, 42, 2);
    expect(repo.findLessonWithModule).toHaveBeenCalledWith(scope, 2, true);
    expect(repo.isAssigned).toHaveBeenCalledWith(scope, 42, 5);
    expect(journeys.assertCourseUnlocked).toHaveBeenCalledWith(scope, 42, 5);
    expect(overdueLock.assertNotLocked).toHaveBeenCalledWith(scope, 42, 5);
    expect(repo.recordLessonView).not.toHaveBeenCalled();
    expect(repo.lessonResources).not.toHaveBeenCalled();
    expect(r).toEqual(expect.objectContaining({ courseId: 5, moduleId: 10, unlockedLessonIds: [1, 2] }));
  });

  it('404s a lesson that is not live in scope, 403s a learner not on the course', async () => {
    await expect(make({ findLessonWithModule: jest.fn().mockResolvedValue(null) }).svc.lessonAccess(scope, 42, 2))
      .rejects.toBeInstanceOf(NotFoundException);
    const notAssigned = make({ isAssigned: jest.fn().mockResolvedValue(false) });
    await expect(notAssigned.svc.lessonAccess(scope, 42, 2)).rejects.toBeInstanceOf(ForbiddenException);
    expect(notAssigned.journeys.assertCourseUnlocked).not.toHaveBeenCalled();
  });

  it('refuses a lesson still locked by the in-course sequence', async () => {
    const { svc } = make({ findLessonWithModule: jest.fn().mockResolvedValue({ id: 3, module_id: 10, course_id: 5 }) });
    await expect(svc.lessonAccess(scope, 42, 3)).rejects.toThrow(/locked/);
  });

  it('passes a journey or due-date refusal straight through', async () => {
    const m = make();
    m.journeys.assertCourseUnlocked.mockRejectedValue(new ForbiddenException('journey'));
    await expect(m.svc.lessonAccess(scope, 42, 2)).rejects.toThrow('journey');
    const o = make();
    o.overdueLock.assertNotLocked.mockRejectedValue(new ForbiddenException('overdue'));
    await expect(o.svc.lessonAccess(scope, 42, 2)).rejects.toThrow('overdue');
  });

  it('the learner lesson read goes through it and still records the first view', async () => {
    const { svc, repo } = make();
    jest.spyOn(svc as any, 'shapeLesson').mockReturnValue({ ok: true });
    await expect(svc.lesson(scope, 42, 2)).resolves.toEqual({ ok: true });
    expect(repo.findLessonWithModule).toHaveBeenCalledWith(scope, 2, true);
    expect(repo.lessonResources).toHaveBeenCalledWith(2);
    expect(repo.recordLessonView).toHaveBeenCalledWith(scope, 42, 2);
  });
});
