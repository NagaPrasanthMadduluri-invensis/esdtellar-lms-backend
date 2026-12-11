/**
 * Course management backend (brief 2026-12-11, items 1, 2, 3, 5, 6):
 * public_id on the single-course reads, certificate on/off and learning
 * objectives, the text lesson, the lesson completion method and custom course
 * completion rules. See specs/course-management.md.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent, type Person } from './helpers';
import { assign, buildCourse, notificationsOf, ok } from './support/2';

/** A fresh learner in org A, signed in. */
async function freshLearner(app: NestExpressApplication, admin: Agent): Promise<{ me: Person; agent: Agent }> {
  const me = await newPerson(admin, fixtures().A);
  return { me, agent: await signIn(app, me) };
}

describe('course management', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
  });
  afterAll(async () => { await app.close(); });

  describe('item 1: public_id on create, read and update', () => {
    it('returns course.public_id from POST, GET by number and by uuid, and PUT', async () => {
      const r = await adminA.post('/api/admin/courses').send({ name: 'Public id course' });
      expect(r.status).toBe(201);
      const { id, public_id } = r.body.course;
      expect(public_id).toMatch(/^[0-9a-f-]{36}$/);
      const [row] = await dbQuery('SELECT public_id FROM courses WHERE id = $1', [id]);
      expect(public_id).toBe(row.public_id);

      const byNum = await adminA.get(`/api/admin/courses/${id}`).expect(200);
      expect(byNum.body.course.public_id).toBe(public_id);
      const byUuid = await adminA.get(`/api/admin/courses/${public_id}`).expect(200);
      expect(byUuid.body.course).toEqual(expect.objectContaining({ id, public_id }));
      const put = await adminA.put(`/api/admin/courses/${public_id}`).send({ name: 'Public id course 2' }).expect(200);
      expect(put.body.course.public_id).toBe(public_id);
    });
  });

  describe('item 3: certificate on/off and learning objectives', () => {
    it('round-trips through create, read and update; omitted keys keep their value', async () => {
      const r = await adminA.post('/api/admin/courses').send({
        name: 'Objectives course', certificate_enabled: false,
        learning_objectives: ['  Explain the basics ', '', 'Apply them'],
      });
      expect(r.status).toBe(201);
      expect(r.body.course).toEqual(expect.objectContaining({ certificate_enabled: false, learning_objectives: ['Explain the basics', 'Apply them'] }));
      const id = r.body.course.id;

      // A PUT that names neither field keeps both.
      const put = await adminA.put(`/api/admin/courses/${id}`).send({ name: 'Objectives course 2' }).expect(200);
      expect(put.body.course).toEqual(expect.objectContaining({ certificate_enabled: false, learning_objectives: ['Explain the basics', 'Apply them'] }));
      const got = await adminA.get(`/api/admin/courses/${id}`).expect(200);
      expect(got.body.course).toEqual(expect.objectContaining({ certificate_enabled: false, learning_objectives: ['Explain the basics', 'Apply them'] }));

      // Explicit values change them; null clears the list.
      const put2 = await adminA.put(`/api/admin/courses/${id}`).send({ name: 'Objectives course 2', certificate_enabled: true, learning_objectives: null }).expect(200);
      expect(put2.body.course).toEqual(expect.objectContaining({ certificate_enabled: true, learning_objectives: [] }));

      // Defaults on a course created without them.
      const plain = await adminA.post('/api/admin/courses').send({ name: 'Plain course' }).expect(201);
      expect(plain.body.course).toEqual(expect.objectContaining({ certificate_enabled: true, learning_objectives: [] }));
    });

    it('validates objectives: at most 10, each at most 200 characters, text only', async () => {
      await adminA.post('/api/admin/courses').send({ name: 'Bad', learning_objectives: Array.from({ length: 11 }, (_, i) => `o${i}`) }).expect(400);
      await adminA.post('/api/admin/courses').send({ name: 'Bad', learning_objectives: ['x'.repeat(201)] }).expect(400);
      await adminA.post('/api/admin/courses').send({ name: 'Bad', learning_objectives: [5] }).expect(400);
      await adminA.post('/api/admin/courses').send({ name: 'Bad', learning_objectives: 'not a list' }).expect(400);
      await adminA.post('/api/admin/courses').send({ name: 'Bad', certificate_enabled: 'yes' }).expect(400);
    });

    it('a course with certificate_enabled = false completes without a certificate', async () => {
      const course = await buildCourse(adminA, { lessons: 1, extra: { certificate_enabled: false, learning_objectives: ['Know it'] } });
      const { me, agent } = await freshLearner(app, adminA);
      await assign(adminA, course.id, [me.id]);

      const detail = await agent.get(`/api/learner/courses/${course.id}`).expect(200);
      expect(detail.body.course.learning_objectives).toEqual(['Know it']);

      await agent.post(`/api/learner/lessons/${course.lessonIds[0]}/complete`).expect((r) => ok(r));
      await agent.post(`/api/learner/lessons/${course.lessonIds[0]}/complete`).expect((r) => ok(r));
      expect(await dbQuery('SELECT id FROM certificates WHERE user_id = $1 AND course_id = $2', [me.id, course.id])).toHaveLength(0);
      const d = await agent.get(`/api/learner/courses/${course.id}`).expect(200);
      expect(d.body.enrollment.status).toBe('completed');
      expect(await notificationsOf(me.id, 'certificate_issued')).toHaveLength(0);
    });
  });
});
