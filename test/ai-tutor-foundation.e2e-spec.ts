/**
 * AI tutor, phase 0 (owner 2026-12-12; v2 docs/ai-tutor/05): the shared
 * lesson-access rule (D10), the answer key only after a pass (D9), heading
 * anchors on text lessons, and the per-organization tutor switch (D5).
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent } from './helpers';
import { assign, buildCourse } from './support/2';

const mcq = () => ({
  question_text: 'Capital of France?',
  question_type: 'mcq',
  explanation: 'Because Paris.',
  options: [{ option_text: 'Paris', is_correct: true }, { option_text: 'Rome' }],
});

type Q = { id: number; options: { id: number; option_text: string }[] };

describe('AI tutor foundation', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let learnerA: Agent;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    learnerA = await signIn(app, fx.A.learner);
  });
  afterAll(async () => { await app.close(); });

  describe('lesson access (D10)', () => {
    it('refuses a lesson of an unpublished course or an inactive module; an archived course stays open', async () => {
      const c = await buildCourse(adminA);
      const p = await newPerson(adminA, fx.A);
      const me = await signIn(app, p);
      await assign(adminA, c.id, [p.id]);
      const lessonId = c.lessonIds[0];
      await me.get(`/api/learner/lessons/${lessonId}`).expect(200);

      await dbQuery('UPDATE courses SET is_active = 0 WHERE id = $1', [c.id]);
      await me.get(`/api/learner/lessons/${lessonId}`).expect(404);
      await me.post(`/api/learner/lessons/${lessonId}/complete`).expect(404);
      await dbQuery('UPDATE courses SET is_active = 1 WHERE id = $1', [c.id]);

      await dbQuery('UPDATE course_modules SET is_active = 0 WHERE id = $1', [c.moduleId]);
      await me.get(`/api/learner/lessons/${lessonId}`).expect(404);
      await me.post(`/api/learner/lessons/${lessonId}/complete`).expect(404);
      await dbQuery('UPDATE course_modules SET is_active = 1 WHERE id = $1', [c.moduleId]);

      // People already on an archived course keep it (CONTEXT.md "Archived").
      await dbQuery('UPDATE courses SET archived_at = now() WHERE id = $1', [c.id]);
      await me.get(`/api/learner/lessons/${lessonId}`).expect(200);
      await me.post(`/api/learner/lessons/${lessonId}/complete`).expect(200);
    });

    it('the Admin preview still opens a draft course lesson', async () => {
      const c = await buildCourse(adminA);
      await dbQuery('UPDATE courses SET is_active = 0 WHERE id = $1', [c.id]);
      await adminA.get(`/api/admin/lessons/${c.lessonIds[0]}/preview`).expect(200);
    });
  });

  describe('text lesson headings', () => {
    it('serves H1–H3 with stable anchors; the stored body keeps none', async () => {
      const c = await buildCourse(adminA, { lessons: 0 });
      const l = await adminA.post(`/api/admin/modules/${c.moduleId}/lessons`).send({
        title: 'Read me', content_type: 'text', duration_minutes: 5,
        body_html: '<h2>Core concepts</h2><p>a</p><h3>Next steps</h3><p>b</p>',
      }).expect(201);
      const p = await newPerson(adminA, fx.A);
      const me = await signIn(app, p);
      await assign(adminA, c.id, [p.id]);
      const r = await me.get(`/api/learner/lessons/${l.body.lesson.id}`).expect(200);
      const body = JSON.stringify(r.body);
      expect(body).toContain('<h2 id=\\"sec-1-core-concepts\\">Core concepts</h2>');
      expect(body).toContain('<h3 id=\\"sec-2-next-steps\\">');
      const [stored] = await dbQuery<{ body_html: string }>('SELECT body_html FROM lessons WHERE id = $1', [l.body.lesson.id]);
      expect(stored.body_html).not.toContain('id=');
    });
  });

  describe('answer key only after a pass (D9)', () => {
    it('a failed attempt says right/wrong but carries no key, here or in the review; a pass reveals it', async () => {
      const c = await buildCourse(adminA);
      const p = await newPerson(adminA, fx.A);
      const me = await signIn(app, p);
      await assign(adminA, c.id, [p.id]);
      const { body: { assessment: a } } = await adminA.post(`/api/admin/courses/${c.id}/assessments`).send({ title: 'Quiz', passing_score: 60 }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/questions`).send(mcq()).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/attach`).expect(200);
      const [{ public_id: pub }] = await dbQuery('SELECT public_id FROM assessments WHERE id = $1', [a.id]);
      // Lessons first, so the assessment opens.
      await me.post(`/api/learner/lessons/${c.lessonIds[0]}/complete`).expect(200);

      const view = await me.get(`/api/learner/assessments/${pub}`).expect(200);
      const q = view.body.questions[0] as Q;
      const paris = q.options.find((o) => o.option_text === 'Paris')!.id;
      const rome = q.options.find((o) => o.option_text === 'Rome')!.id;

      const fail = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: q.id, selected_option_id: rome }] }).expect(200);
      expect(fail.body.result.is_passed).toBe(false);
      expect(fail.body.result.questions_review[0]).toEqual(expect.objectContaining({
        selected_option_id: rome, is_correct: false, correct_option_id: null, correct_option_ids: [], explanation: null,
      }));
      expect(JSON.stringify(fail.body)).not.toContain('Because Paris.');
      const failReview = await me.get(`/api/learner/assessments/${pub}/attempts/${fail.body.result.attempt_id}`).expect(200);
      expect(JSON.stringify(failReview.body)).not.toContain('Because Paris.');

      const pass = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: q.id, selected_option_id: paris }] }).expect(200);
      expect(pass.body.result.is_passed).toBe(true);
      expect(pass.body.result.questions_review[0]).toEqual(expect.objectContaining({ correct_option_id: paris, explanation: 'Because Paris.' }));
      // Once passed, the earlier attempt's review shows the key too.
      const later = await me.get(`/api/learner/assessments/${pub}/attempts/${fail.body.result.attempt_id}`).expect(200);
      expect(JSON.stringify(later.body)).toContain('Because Paris.');
    });
  });

  describe('per-organization AI tutor switch (D5)', () => {
    it('is off by default, an admin turns it on for their own org only, a learner cannot', async () => {
      const before = await adminA.get('/api/admin/organization').expect(200);
      expect(before.body.organization.ai_tutor_enabled).toBe(false);
      await adminA.patch('/api/admin/organization').send({ ai_tutor_enabled: true }).expect(200);
      expect((await adminA.get('/api/admin/organization').expect(200)).body.organization.ai_tutor_enabled).toBe(true);
      expect((await adminB.get('/api/admin/organization').expect(200)).body.organization.ai_tutor_enabled).toBe(false);
      await learnerA.patch('/api/admin/organization').send({ ai_tutor_enabled: false }).expect(403);
      await adminA.patch('/api/admin/organization').send({ ai_tutor_enabled: 'yes' }).expect(400);
      await adminA.patch('/api/admin/organization').send({ ai_tutor_enabled: false }).expect(200);
    });
  });
});
