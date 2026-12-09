/**
 * Learner progress (CONTEXT.md: dashboard, My Courses, lessons, My Progress,
 * achievements, learning hours) and the manager's Team Learning module
 * (view_team_learning: direct reports only, nudge, xlsx export).
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent } from './helpers';
import { makeCourse, notificationsFor, waitFor, type CourseFx } from './support/4';
import { makeSession } from './support/3';
import { TEST_DUE } from './helpers';

describe('learner progress and team learning', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let learner: Agent;
  let course: CourseFx;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    learner = await signIn(app, fx.A.learner);
    course = await makeCourse(adminA, { assign: [fx.A.learner.id, fx.A.learner2.id], lessons: 2, minutes: 30 });
  });
  afterAll(async () => { await app.close(); });

  describe('my courses and lessons', () => {
    it('lists the assigned course with its overview and opens its detail by public id', async () => {
      const list = await learner.get('/api/learner/courses').expect(200);
      expect(list.body.overview).toEqual(expect.objectContaining({ totalAssigned: expect.any(Number) }));
      // A next deadline carries its raw date for the client to format in the
      // learner's language (specs/i18n.md), beside the English `short`.
      if (list.body.overview.nextDeadline) {
        expect(list.body.overview.nextDeadline.date).toMatch(/^\d{4}-\d{2}-\d{2}/);
      }
      const card = list.body.courses.find((c: { course: { id: number } }) => c.course.id === course.id);
      expect(card.course.public_id).toBe(course.publicId);
      expect(card.status).toBe('assigned');

      const detail = await learner.get(`/api/learner/courses/${course.publicId}`).expect(200);
      expect(JSON.stringify(detail.body)).toContain(course.name);
    });

    it('opens a lesson and completing every lesson completes the course, credits hours and stays idempotent', async () => {
      const first = await learner.get(`/api/learner/lessons/${course.lessons[0].publicId}`).expect(200);
      expect(JSON.stringify(first.body)).toContain('Lesson 1');

      for (const l of course.lessons) {
        const r = await learner.post(`/api/learner/lessons/${l.publicId}/complete`);
        expect(r.status).toBe(200);
      }
      const done = await dbQuery(
        'SELECT lesson_id FROM user_lesson_completions WHERE user_id = $1 AND lesson_id = ANY($2)',
        [fx.A.learner.id, course.lessons.map((l) => l.id)],
      );
      expect(done).toHaveLength(2);

      // Completing again earns nothing new (one row per lesson).
      await learner.post(`/api/learner/lessons/${course.lessons[0].publicId}/complete`).expect(200);
      const again = await dbQuery('SELECT COUNT(*)::int AS n FROM user_lesson_completions WHERE user_id = $1 AND lesson_id = $2', [fx.A.learner.id, course.lessons[0].id]);
      expect(again[0].n).toBe(1);

      const courses = await learner.get('/api/learner/courses').expect(200);
      const card = courses.body.courses.find((c: { course: { id: number } }) => c.course.id === course.id);
      expect(card.status).toBe('completed');
      expect(card.progressPct).toBe(100);
      // A completed card says when (the last lesson, here: no assessment).
      expect(typeof card.completedAt).toBe('string');
      expect(card.completedAt.slice(0, 10)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('refuses a learner who was not assigned the course, and another organization 404s', async () => {
      const outsider = await newPerson(adminA, fx.A);
      const o = await signIn(app, outsider);
      const r = await o.get(`/api/learner/lessons/${course.lessons[0].publicId}`);
      expect([403, 404]).toContain(r.status);
      const c = await o.post(`/api/learner/lessons/${course.lessons[0].publicId}/complete`);
      expect([403, 404]).toContain(c.status);

      const b = await signIn(app, fx.B.learner);
      await b.get(`/api/learner/courses/${course.publicId}`).expect(404);
      await b.get(`/api/learner/lessons/${course.lessons[0].publicId}`).expect(404);
    });

    it('an admin cannot use learner routes', async () => {
      await adminA.get('/api/learner/dashboard').expect(403);
    });
  });

  describe('dashboard, progress, achievements, learning hours', () => {
    it('the dashboard carries stats, points, rank and the cohort cards', async () => {
      const r = await learner.get('/api/learner/dashboard').expect(200);
      for (const k of ['enrolled_courses', 'stats', 'points', 'rank', 'streak', 'certificates', 'points_this_month', 'cohort_leaderboard']) {
        expect(r.body).toHaveProperty(k);
      }
      expect(r.body.points).toBeGreaterThanOrEqual(100); // a course completed pays 100
    });

    it('My Progress summarises completion and hours that agree with the learning-hours page', async () => {
      const p = await learner.get('/api/learner/progress').expect(200);
      expect(p.body.summary.completed).toBeGreaterThanOrEqual(1);
      expect(p.body.summary.assigned).toBeGreaterThanOrEqual(p.body.summary.completed);
      for (const k of ['courseHistory', 'learningHours', 'hoursByPeriod', 'hoursByYear']) expect(p.body).toHaveProperty(k);

      const h = await learner.get('/api/learner/learning-hours').expect(200);
      expect(h.body.summary).toEqual(expect.objectContaining({ goal: 10, statusLabel: expect.any(String) }));
      // Two 30-minute lessons completed = at least one hour, the same all-time figure on both pages.
      expect(h.body.summary.allTime).toBeGreaterThanOrEqual(1);
      expect(p.body.summary.allTimeHours).toBe(h.body.summary.allTime);
      for (const k of ['hoursByPeriod', 'weeklyTrend', 'modeBreakdown']) expect(h.body).toHaveProperty(k);
    });

    it('achievements report earned badges and a points history that adds up', async () => {
      const a = await learner.get('/api/learner/achievements').expect(200);
      expect(a.body.summary).toEqual(expect.objectContaining({ points: expect.any(Number), earnedCount: expect.any(Number) }));
      const firstSteps = a.body.badges.find((b: { id: string }) => b.id === 'first_steps');
      expect(firstSteps.earned).toBe(true);
      expect(Array.isArray(a.body.pointsHistory)).toBe(true);
      // The next badge carries its hint's ingredients so the client can say it
      // in the learner's language (specs/i18n.md).
      if (a.body.nextBadge) {
        expect(a.body.nextBadge.hint_params).toEqual({
          metric: expect.any(String), threshold: expect.any(Number), remaining: expect.any(Number),
        });
        expect(a.body.nextBadge.hint_params.remaining).toBeGreaterThanOrEqual(0);
      }
    });
  });

  describe('team learning (manager)', () => {
    it('lists only the manager\'s direct reports with a summary', async () => {
      const notMine = await newPerson(adminA, fx.A);
      const mgr = await signIn(app, fx.A.manager);
      const r = await mgr.get('/api/learner/team').expect(200);
      const ids = r.body.team.map((t: { id: number }) => t.id).sort();
      // Other spec files may give this manager more reports in a full run: the
      // rule is that EVERY listed person reports to them, and no one else does.
      expect(ids).toEqual(expect.arrayContaining([fx.A.learner.id, fx.A.learner2.id]));
      expect(ids).not.toContain(notMine.id);
      const reports = await dbQuery<{ id: number }>('SELECT id FROM users WHERE manager_id = $1 AND is_active = 1', [fx.A.manager.id]);
      expect(new Set(ids)).toEqual(new Set(reports.map((x) => x.id)));
      expect(r.body.summary).toEqual(expect.objectContaining({ size: ids.length, monthlyHoursGoal: 10 }));
      const me = r.body.team.find((t: { id: number }) => t.id === fx.A.learner.id);
      expect(me.coursesCompleted).toBeGreaterThanOrEqual(1);
    });

    it('a manager with no reports sees an empty team with a note', async () => {
      const lonely = await newPerson(adminA, fx.A, 'manager');
      const m = await signIn(app, lonely);
      const r = await m.get('/api/learner/team').expect(200);
      expect(r.body.team).toEqual([]);
      expect(r.body.summary.note).toEqual(expect.any(String));
    });

    it('nudges a direct report (a named notification) and refuses anybody else', async () => {
      const mgr = await signIn(app, fx.A.manager);
      const r = await mgr.post(`/api/learner/team/${fx.A.learner2.id}/nudge`).expect(200);
      expect(r.body).toEqual(expect.objectContaining({ ok: true }));
      const rows = await waitFor(async () => {
        const n = await notificationsFor(fx.A.learner2.id, 'manager_nudge');
        return n.length ? n : null;
      });
      expect(rows!.at(-1)!.title).toContain('Manager');

      const stranger = await newPerson(adminA, fx.A);
      await mgr.post(`/api/learner/team/${stranger.id}/nudge`).expect(404);
      // Another organization's manager cannot nudge this org's learner.
      const mgrB = await signIn(app, fx.B.manager);
      await mgrB.post(`/api/learner/team/${fx.A.learner.id}/nudge`).expect(404);
    });

    it('exports the team as an xlsx workbook', async () => {
      const mgr = await signIn(app, fx.A.manager);
      const r = await mgr.post('/api/learner/team/export').buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toMatch(/spreadsheetml\.sheet/);
      expect(r.headers['content-disposition']).toMatch(/\.xlsx/);
      expect((r.body as Buffer).subarray(0, 2).toString()).toBe('PK'); // a zip container
    });

    it('a plain learner gets 403 on every team route', async () => {
      await learner.get('/api/learner/team').expect(403);
      await learner.post('/api/learner/team/export').expect(403);
      await learner.post(`/api/learner/team/${fx.A.learner2.id}/nudge`).expect(403);
    });
  });

  describe('learner screens data: due date, minutes left, early-by, certificate id, lesson course', () => {
    it('prefers the admin-set due date and carries minutes left and the early-bonus day on list, detail and Home', async () => {
      const p = await newPerson(adminA, fx.A);
      const me = await signIn(app, p);
      const c = await makeCourse(adminA, { assign: [p.id], lessons: 2, minutes: 30 });

      // No admin date yet: the generic window applies, and early-by is assigned date + the same window.
      const before = (await me.get('/api/learner/courses').expect(200)).body.courses.find((x: { course: { id: number } }) => x.course.id === c.id);
      expect(before.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}/);
      expect(before.earlyBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(before.remainingMinutes).toBe(60);

      // The date L&D chose wins everywhere.
      await dbQuery('UPDATE user_course_assignments SET due_date = $1 WHERE user_id = $2 AND course_id = $3', ['2031-12-22', p.id, c.id]);
      const list = (await me.get('/api/learner/courses').expect(200)).body.courses.find((x: { course: { id: number } }) => x.course.id === c.id);
      expect(list.dueDate.slice(0, 10)).toBe('2031-12-22');
      expect(list.remainingMinutes).toBeGreaterThanOrEqual(0);
      expect(list.earlyBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const detail = (await me.get(`/api/learner/courses/${c.publicId}`).expect(200)).body;
      expect(detail.enrollment.due_date.slice(0, 10)).toBe('2031-12-22');
      expect(detail.enrollment.remaining_minutes).toBe(60);
      expect(detail.enrollment.early_by).toBe(list.earlyBy);
      expect(detail.enrollment).toHaveProperty('certificate_public_id');
      expect(detail.enrollment.certificate_public_id).toBeNull();

      const home = (await me.get('/api/learner/dashboard').expect(200)).body.enrolled_courses.find((x: { course?: { id: number }; course_id?: number }) => (x.course?.id ?? x.course_id) === c.id);
      expect(home).toBeDefined();
      expect(home.due_date.slice(0, 10)).toBe('2031-12-22');
      expect(home.remaining_minutes).toBe(60);

      // Minutes left shrink as lessons are done, and never go below zero.
      await me.post(`/api/learner/lessons/${c.lessons[0].publicId}/complete`).expect(200);
      const half = (await me.get('/api/learner/courses').expect(200)).body.courses.find((x: { course: { id: number } }) => x.course.id === c.id);
      expect(half.remainingMinutes).toBe(30);
      await me.post(`/api/learner/lessons/${c.lessons[1].publicId}/complete`).expect(200);
      const done = (await me.get('/api/learner/courses').expect(200)).body.courses.find((x: { course: { id: number } }) => x.course.id === c.id);
      expect(done.remainingMinutes).toBe(0);

      // Another organization still cannot see the course.
      await (await signIn(app, fx.B.learner)).get(`/api/learner/courses/${c.publicId}`).expect(404);
    });

    it('My Progress lists every non-session course (path steps as kind path), and counts sessions apart', async () => {
      const p = await newPerson(adminA, fx.A);
      const me = await signIn(app, p);
      const direct = await makeCourse(adminA, { assign: [p.id], lessons: 1 });
      const stepA = await makeCourse(adminA, { lessons: 1 });
      const stepB = await makeCourse(adminA, { lessons: 1 });
      const j = await adminA.post('/api/admin/journeys').send({ title: `Path ${Date.now()}`, badge_label: 'Pathfinder', points_bonus: 10 }).expect(201);
      const jid = Number(j.body.journey.id);
      await adminA.put(`/api/admin/journeys/${jid}/courses`).send({ courses: [stepA, stepB].map((c) => ({ course_id: c.id, is_required: true })) }).expect(200);
      await adminA.post(`/api/admin/journeys/${jid}/assign`).send({ user_ids: [p.id], due_date: TEST_DUE() }).expect((x) => expect(x.status).toBeLessThan(300));
      const sess = await makeSession(adminA, fx.A, { date: '2030-03-15' });
      await adminA.post(`/api/admin/sessions/${sess.id}/roster`).send({ user_id: p.id }).expect(200);

      const r = (await me.get('/api/learner/progress').expect(200)).body;
      const rows = r.learningHistory.courses as { kind: string; course?: { id: number }; courseId?: number; id?: number }[];
      // 1 direct course + 2 path steps; the session is not among them.
      expect(rows).toHaveLength(3);
      expect(r.summary.assigned).toBe(3);
      expect(rows.length).toBe(r.summary.assigned);
      expect(rows.filter((x) => x.kind === 'path')).toHaveLength(2);
      expect(rows.filter((x) => x.kind === 'course')).toHaveLength(1);
      expect(rows.some((x) => x.kind === 'session')).toBe(false);
      expect(r.summary.sessions).toBe(1);
      expect(r.learningHistory.sessions).toHaveLength(1);

      // Home tells the same story (audit X1): its Learning journey and its due
      // list cover the same courses as its counts, not the session as well.
      const home = (await me.get('/api/learner/dashboard').expect(200)).body;
      const courseIds = new Set([direct.id, stepA.id, stepB.id]);
      expect(home.stats.assigned_courses).toBe(3);
      expect(home.journey.total).toBe(home.stats.assigned_courses);
      expect(home.journey.courses.every((c: { course_id: number }) => courseIds.has(c.course_id))).toBe(true);
      expect(home.upcoming_deadlines.every((c: { course_id: number }) => courseIds.has(c.course_id))).toBe(true);
    });

    it('a course at 100% lessons with an untried live assessment is in progress, failed after a miss, completed after a pass', async () => {
      const p = await newPerson(adminA, fx.A);
      const me = await signIn(app, p);
      const c = await makeCourse(adminA, { assign: [p.id], lessons: 1 });
      const a = await adminA.post(`/api/admin/courses/${c.id}/assessments`).send({ title: 'Gate' }).expect(201);
      const aid = a.body.assessment.id;
      const qq = await adminA.post(`/api/admin/assessments/${aid}/questions`).send({ question_text: 'Two?', question_type: 'mcq', options: [{ option_text: 'Right', is_correct: true }, { option_text: 'Wrong' }] }).expect(201);
      await adminA.post(`/api/admin/assessments/${aid}/attach`).expect(200);
      const [{ public_id: pub }] = await dbQuery('SELECT public_id FROM assessments WHERE id = $1', [aid]);
      await me.post(`/api/learner/lessons/${c.lessons[0].publicId}/complete`).expect(200);

      const states = async () => {
        const card = (await me.get('/api/learner/courses').expect(200)).body.courses.find((x: { course: { id: number } }) => x.course.id === c.id);
        const prog = (await me.get('/api/learner/progress').expect(200)).body;
        const row = prog.courseHistory.find((x: { course?: { id: number }; courseId?: number; id?: number }) => (x.course?.id ?? x.courseId ?? x.id) === c.id);
        return { card, row, prog };
      };
      const answer = (t: string) => me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: qq.body.question.id, selected_option_id: qq.body.question.options.find((o: { option_text: string }) => o.option_text === t).id }] }).expect(200);

      const untried = await states();
      // The final assessment is one more step (owner, 2026-12-08): 1 lesson of
      // 1 done + assessment untried = 50%, never 100% before the pass.
      expect(untried.card.progressPct).toBe(50);
      expect(untried.card.lessonsPct).toBe(100);
      expect(untried.card.status).toBe('in-progress');
      expect(untried.card.state).toBe('assessment_pending');
      const home = async () => (await me.get('/api/learner/dashboard').expect(200)).body.enrolled_courses.find((x: { course: { id: number } }) => x.course.id === c.id);
      expect(await home()).toEqual(expect.objectContaining({ progress_percentage: 50, lessons_percentage: 100 }));
      const detail = async () => (await me.get(`/api/learner/courses/${c.id}`).expect(200)).body.enrollment;
      expect(await detail()).toEqual(expect.objectContaining({ status: 'active', progress_percentage: 50, lessons_percentage: 100 }));
      expect(untried.row.status).toBe('in progress');
      expect(untried.prog.summary.completed).toBe(0);
      expect(untried.prog.summary.inProgress).toBe(1);
      expect(untried.card.completedAt).toBeNull();

      await answer('Wrong');
      const failed = await states();
      expect(failed.card.status).toBe('failed');
      expect(failed.row.status).toBe('failed');
      expect(failed.card.progressPct).toBe(50);

      await answer('Right');
      const passed = await states();
      expect(passed.card.status).toBe('completed');
      expect(passed.row.status).toBe('completed');
      // Completed on the day of the pass (later than the last lesson).
      const [{ at }] = await dbQuery<{ at: Date }>('SELECT MIN(submitted_at) AS at FROM user_assessment_attempts WHERE user_id = $1 AND is_passed = 1', [p.id]);
      // Instants compared as instants: the API sends ISO `…Z`.
      expect(passed.card.completedAt).toMatch(/Z$/);
      expect(new Date(passed.card.completedAt).toISOString().slice(0, 19)).toBe(new Date(at).toISOString().slice(0, 19));
      expect(passed.card.bestScore).toBe(100);
      expect(passed.prog.summary.completed).toBe(1);
      expect(passed.card.progressPct).toBe(100);
      expect(await home()).toEqual(expect.objectContaining({ progress_percentage: 100 }));
      expect(await detail()).toEqual(expect.objectContaining({ status: 'completed', progress_percentage: 100 }));
    });

    it('the lesson payload names its course', async () => {
      const c = await makeCourse(adminA, { assign: [fx.A.learner2.id], lessons: 1 });
      const me = await signIn(app, fx.A.learner2);
      const r = await me.get(`/api/learner/lessons/${c.lessons[0].publicId}`).expect(200);
      expect(r.body.course).toEqual({ name: c.name, public_id: c.publicId });
      await (await signIn(app, fx.B.learner)).get(`/api/learner/lessons/${c.lessons[0].publicId}`).expect((x) => expect([403, 404]).toContain(x.status));
    });
  });

  it('org B admin is unaffected (sanity: its learners hold none of org A content)', async () => {
    const b = await signIn(app, fx.B.learner);
    const r = await b.get('/api/learner/courses').expect(200);
    expect(JSON.stringify(r.body)).not.toContain(course.name);
    void adminB;
  });
});
