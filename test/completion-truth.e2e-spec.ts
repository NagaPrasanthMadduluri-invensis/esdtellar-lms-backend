/**
 * Completion never depends on a certificate (owner 2026-12-11: "with the
 * certificate off, that should not block the course completion").
 *
 * A course with its certificate switched off and a course with an
 * 80%-of-lessons completion rule both count as COMPLETED on every reader:
 * admin reports and analytics, the users progress list and learner detail,
 * the admin course library, the learner's own pages, and learning paths. The
 * 0115 backfill records every historical completion and drops none.
 * See src/modules/journeys/course-complete.sql.ts and specs/course-management.md.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, TEST_DUE, uniq, type Agent, type Person } from './helpers';
import { assign, buildCourse, type BuiltCourse } from './support/2';

const complete = (agent: Agent, lessonId: number) =>
  agent.post(`/api/learner/lessons/${lessonId}/complete`).expect((r) => expect(r.status).toBeLessThan(300));

/** Every object in a JSON tree, so a test can find a course row whatever its envelope. */
function objects(v: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(v)) v.forEach((x) => objects(x, out));
  else if (v && typeof v === 'object') {
    out.push(v as Record<string, unknown>);
    Object.values(v).forEach((x) => objects(x, out));
  }
  return out;
}

describe('completion never depends on a certificate', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
  });
  afterAll(async () => { await app.close(); });

  describe('a certificate-off course and an 80%-rule course', () => {
    let off: BuiltCourse;
    let rule80: BuiltCourse;
    let me: Person;
    let agent: Agent;
    let totalBefore: number;

    beforeAll(async () => {
      off = await buildCourse(adminA, { lessons: 2, extra: { certificate_enabled: false } });
      rule80 = await buildCourse(adminA, { lessons: 5, extra: { completion_rule: { lessons: { percent: 80 } } } });
      me = await newPerson(adminA, fx.A);
      agent = await signIn(app, me);
      await assign(adminA, off.id, [me.id]);
      await assign(adminA, rule80.id, [me.id]);
      totalBefore = Number((await adminA.get('/api/admin/dashboard').expect(200)).body.stats.totalCompleted);

      for (const id of off.lessonIds) await complete(agent, id);
      for (const id of rule80.lessonIds.slice(0, 4)) await complete(agent, id); // 80%
    });

    it('records both completions; only the certificate-on course has a certificate', async () => {
      const rows = await dbQuery('SELECT course_id FROM course_completions WHERE user_id = $1 ORDER BY course_id', [me.id]);
      expect(rows.map((r) => r.course_id)).toEqual([off.id, rule80.id].sort((a, b) => a - b));
      expect(await dbQuery('SELECT 1 FROM certificates WHERE user_id = $1 AND course_id = $2', [me.id, off.id])).toHaveLength(0);
      expect(await dbQuery('SELECT 1 FROM certificates WHERE user_id = $1 AND course_id = $2', [me.id, rule80.id])).toHaveLength(1);
    });

    it('learner pages: course detail, My Courses, Home and My Progress say completed', async () => {
      for (const c of [off, rule80]) {
        const d = await agent.get(`/api/learner/courses/${c.id}`).expect(200);
        expect(d.body.enrollment.status).toBe('completed');
      }
      const list = await agent.get('/api/learner/courses').expect(200);
      for (const c of [off, rule80]) {
        const card = objects(list.body).find((o) => o.status !== undefined && (o.course as { id?: number } | undefined)?.id === c.id);
        expect(card).toEqual(expect.objectContaining({ status: 'completed', completedAt: expect.anything() }));
      }
      expect(list.body.overview.completed).toBe(2);

      const home = await agent.get('/api/learner/dashboard').expect(200);
      expect(home.body.stats ?? home.body).toEqual(expect.objectContaining({ completed_courses: 2 }));

      const progress = await agent.get('/api/learner/progress').expect(200);
      expect(progress.body.summary.completed).toBe(2);
      for (const c of [off, rule80]) {
        const row = progress.body.courseHistory.find((h: { id: number }) => Number(h.id) === c.id);
        expect(row.status).toBe('completed');
      }
    });

    it('the learner assessments list unlocks at the rule\'s lesson share (80%), not at 100%', async () => {
      const course = await buildCourse(adminA, { lessons: 5, extra: { completion_rule: { lessons: { percent: 80 }, assessments: [] } } });
      const { body: { assessment: a } } = await adminA.post(`/api/admin/courses/${course.id}/assessments`).send({ title: uniq('Quiz'), passing_score: 50 }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({ question_text: '2+2?', question_type: 'mcq', options: [{ option_text: '4', is_correct: true }, { option_text: '5' }] }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/attach`).expect(200);
      const p = await newPerson(adminA, fx.A);
      const pa = await signIn(app, p);
      await assign(adminA, course.id, [p.id]);
      const unlocked = async () => (await pa.get('/api/learner/assessments').expect(200)).body.assessments.find((x: { id: number }) => Number(x.id) === Number(a.id)).is_unlocked;
      for (const id of course.lessonIds.slice(0, 3)) await complete(pa, id);
      expect(await unlocked()).toBe(false);
      await complete(pa, course.lessonIds[3]);
      expect(await unlocked()).toBe(true);
    });

    it('users: the employees list, the directory and the learner detail count both as completed', async () => {
      const emp = await adminA.get('/api/admin/employees').expect(200);
      const row = emp.body.employees.find((e: { id: number }) => e.id === me.id);
      expect(row).toEqual(expect.objectContaining({ status: 'completed', completed_courses: 2, assigned_courses: 2 }));

      const dir = await adminA.get('/api/admin/users/directory').query({ search: me.email, progress: 'completed' }).expect(200);
      expect(dir.body.users.map((u: { id: number }) => u.id)).toContain(me.id);
      expect(dir.body.users.find((u: { id: number }) => u.id === me.id).status).toBe('completed');

      const detail = await adminA.get(`/api/admin/users/${me.id}`).expect(200);
      expect(detail.body.summary.coursesCompleted).toBe(2);
      for (const c of [off, rule80]) {
        expect(detail.body.courses.find((x: { course_id: number }) => x.course_id === c.id).is_complete).toBe(true);
      }
    });

    it('reports and analytics: dashboard, individual and group reports, the course library', async () => {
      const dash = await adminA.get('/api/admin/dashboard').expect(200);
      expect(Number(dash.body.stats.totalCompleted) - totalBefore).toBeGreaterThanOrEqual(2);

      const ind = await adminA.post('/api/admin/reports/individual').send({ user_id: me.id, window: 'all' }).expect(200);
      expect(ind.body.report.kpis).toEqual(expect.arrayContaining([{ label: 'Completed', value: '2' }]));
      for (const c of [off, rule80]) {
        expect(ind.body.report.rows).toEqual(expect.arrayContaining([expect.arrayContaining([c.name, 'Completed'])]));
      }

      const group = await adminA.post('/api/admin/reports/group').send({ types: ['completion'], window: 'all', full: true }).expect(200);
      const rows = objects(group.body).flatMap((o) => (Array.isArray(o.rows) ? (o.rows as unknown[][]) : []));
      for (const c of [off, rule80]) {
        const r = rows.find((x) => Array.isArray(x) && x.includes(c.name) && String(x[0]).startsWith(me.firstName));
        expect(r).toBeDefined();
        // "Completed on" is a date, not a dash.
        expect(r![5]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }

      const lib = await adminA.get('/api/admin/courses').expect(200);
      for (const c of [off, rule80]) {
        const course = objects(lib.body).find((o) => Number(o.id) === c.id && o.completed_count !== undefined);
        expect(course).toEqual(expect.objectContaining({ completed_count: 1 }));
      }

    });

    it('a manual certificate on a certificate-off course is refused with 409 and a clear message', async () => {
      const r = await adminA.post('/api/admin/certificates').send({ userId: me.id, courseId: off.id }).expect(409);
      expect(r.body).toEqual(expect.objectContaining({ code: 'CERTIFICATE_DISABLED', message: expect.stringMatching(/switched off/) }));
      expect(await dbQuery('SELECT 1 FROM certificates WHERE user_id = $1 AND course_id = $2', [me.id, off.id])).toHaveLength(0);
    });
  });

  it('learning paths: a certificate-off step and an 80%-rule step each open the next step', async () => {
    const off = await buildCourse(adminA, { lessons: 1, extra: { certificate_enabled: false } });
    const rule80 = await buildCourse(adminA, { lessons: 5, extra: { completion_rule: { lessons: { percent: 80 } } } });
    const last = await buildCourse(adminA, { lessons: 1 });
    const j = await adminA.post('/api/admin/journeys').send({ title: uniq('Path'), badge_label: 'Pathfinder' }).expect(201);
    const pathId = Number(j.body.journey.id);
    await adminA.put(`/api/admin/journeys/${pathId}/courses`).send({ courses: [off, rule80, last].map((c) => ({ course_id: c.id, is_required: true })) }).expect(200);
    const p = await newPerson(adminA, fx.A);
    await adminA.post(`/api/admin/journeys/${pathId}/assign`).send({ user_ids: [p.id], due_date: TEST_DUE() }).expect((r) => expect(r.status).toBeLessThan(300));
    const me = await signIn(app, p);
    const statuses = async () => (await me.get(`/api/learner/journeys/${pathId}`).expect(200)).body.journey.courses.map((c: { status: string }) => c.status);

    expect(await statuses()).toEqual(['open', 'locked', 'locked']);
    await complete(me, off.lessonIds[0]);
    expect(await statuses()).toEqual(['complete', 'open', 'locked']);
    for (const id of rule80.lessonIds.slice(0, 4)) await complete(me, id);
    expect(await statuses()).toEqual(['complete', 'complete', 'open']);
    await me.get(`/api/learner/lessons/${last.lessonIds[0]}`).expect(200);
  });

  describe('the 0115 backfill', () => {
    const migration = readFileSync(join(__dirname, '..', 'src', 'database', 'migrations', '0115_course_completions_backfill.sql'), 'utf8');
    /** Runs the backfill again, as on the first boot after deploy. */
    const runBackfill = async () => {
      await dbQuery("DELETE FROM course_completion_backfills WHERE name = '0115'");
      await dbQuery(migration);
    };

    it('records every historical completion: certificates, the default rule and a custom rule; skips revoked and unfinished', async () => {
      const orgA = fx.A.id;
      const plain = await buildCourse(adminA, { lessons: 2 });
      const rule = await buildCourse(adminA, { lessons: 5, extra: { completion_rule: { lessons: { percent: 80 } } } });
      const [byLessons, byCert, byRule, revoked, unfinished, already] = await Promise.all(
        Array.from({ length: 6 }, () => newPerson(adminA, fx.A)),
      );
      for (const p of [byLessons, byCert, byRule, revoked, unfinished, already]) await assign(adminA, plain.id, [p.id]);
      await assign(adminA, rule.id, [byRule.id]);

      // History written straight to the tables, as before course_completions existed.
      const lessonAt = '2025-03-04T05:06:07Z';
      const ulc = (userId: number, lessonId: number) => dbQuery(
        'INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1, $2, $3, $4)',
        [userId, lessonId, lessonAt, orgA],
      );
      for (const l of plain.lessonIds) await ulc(byLessons.id, l);
      for (const l of rule.lessonIds.slice(0, 4)) await ulc(byRule.id, l);
      await ulc(unfinished.id, plain.lessonIds[0]);
      const cert = (userId: number, isRevoked: number, at: string) => dbQuery(
        `INSERT INTO certificates (user_id, course_id, certificate_code, issued_at, is_revoked, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [userId, plain.id, uniq('BF').slice(0, 20), at, isRevoked, orgA],
      );
      await cert(byCert.id, 0, '2025-05-06T07:08:09Z');
      await cert(revoked.id, 1, '2025-05-06T07:08:09Z');
      await cert(already.id, 0, '2025-05-06T07:08:09Z');
      await dbQuery(
        'INSERT INTO course_completions (organization_id, user_id, course_id, completed_at) VALUES ($1, $2, $3, $4)',
        [orgA, already.id, plain.id, '2024-01-02T03:04:05Z'],
      );

      await runBackfill();
      await runBackfill(); // idempotent

      const got = async (userId: number, courseId: number) =>
        dbQuery<{ completed_at: Date; by_rule: boolean; organization_id: number }>(
          'SELECT completed_at, by_rule, organization_id FROM course_completions WHERE user_id = $1 AND course_id = $2',
          [userId, courseId],
        );
      expect(await got(byLessons.id, plain.id)).toEqual([{ completed_at: new Date(lessonAt), by_rule: false, organization_id: orgA }]);
      expect(await got(byCert.id, plain.id)).toEqual([{ completed_at: new Date('2025-05-06T07:08:09Z'), by_rule: false, organization_id: orgA }]);
      expect(await got(byRule.id, rule.id)).toEqual([{ completed_at: new Date(lessonAt), by_rule: true, organization_id: orgA }]);
      expect(await got(revoked.id, plain.id)).toEqual([]);
      expect(await got(unfinished.id, plain.id)).toEqual([]);
      // An existing completion keeps its date.
      expect(await got(already.id, plain.id)).toEqual([{ completed_at: new Date('2024-01-02T03:04:05Z'), by_rule: false, organization_id: orgA }]);

      // And the readers agree: the certificate-only learner is completed.
      const detail = await adminA.get(`/api/admin/users/${byCert.id}`).expect(200);
      expect(detail.body.summary.coursesCompleted).toBe(1);
    });

    it('drops no existing completion anywhere in the database', async () => {
      await runBackfill();
      // Every unrevoked course certificate is a recorded completion.
      const certsMissing = await dbQuery(`
        SELECT ce.user_id, ce.course_id FROM certificates ce
         WHERE ce.course_id IS NOT NULL AND ce.journey_id IS NULL AND ce.is_revoked = 0
           AND NOT EXISTS (SELECT 1 FROM course_completions cc
                            WHERE cc.user_id = ce.user_id AND cc.course_id = ce.course_id)`);
      expect(certsMissing).toEqual([]);
      // Every assignment complete under the old lesson-and-pass default rule is recorded.
      const defaultMissing = await dbQuery(`
        SELECT uca.user_id, uca.course_id FROM user_course_assignments uca
          JOIN courses c ON c.id = uca.course_id AND c.completion_rule IS NULL
         WHERE EXISTS (SELECT 1 FROM lessons l JOIN course_modules cm ON cm.id = l.module_id
                        WHERE cm.course_id = uca.course_id AND l.is_active = 1 AND cm.is_active = 1)
           AND NOT EXISTS (SELECT 1 FROM lessons l JOIN course_modules cm ON cm.id = l.module_id
                            WHERE cm.course_id = uca.course_id AND l.is_active = 1 AND cm.is_active = 1
                              AND NOT EXISTS (SELECT 1 FROM user_lesson_completions u
                                               WHERE u.lesson_id = l.id AND u.user_id = uca.user_id))
           AND NOT EXISTS (SELECT 1 FROM assessments a WHERE a.course_id = uca.course_id AND a.is_active = 1
                            AND NOT EXISTS (SELECT 1 FROM user_assessment_attempts t
                                             WHERE t.assessment_id = a.id AND t.user_id = uca.user_id AND t.is_passed = 1))
           AND NOT EXISTS (SELECT 1 FROM course_completions cc
                            WHERE cc.user_id = uca.user_id AND cc.course_id = uca.course_id)`);
      expect(defaultMissing).toEqual([]);
    });

    it('runs once: the marker row stops a reboot from re-running it', async () => {
      const [m] = await dbQuery("SELECT name FROM course_completion_backfills WHERE name = '0115'");
      expect(m).toEqual({ name: '0115' });
      const p = await newPerson(adminA, fx.A);
      const course = await buildCourse(adminA, { lessons: 1 });
      await assign(adminA, course.id, [p.id]);
      await dbQuery(
        'INSERT INTO certificates (user_id, course_id, certificate_code, issued_at, is_revoked, organization_id) VALUES ($1, $2, $3, now(), 0, $4)',
        [p.id, course.id, uniq('BF').slice(0, 20), fx.A.id],
      );
      await dbQuery(migration); // marker present: nothing happens
      expect(await dbQuery('SELECT 1 FROM course_completions WHERE user_id = $1 AND course_id = $2', [p.id, course.id])).toHaveLength(0);
    });
  });
});

