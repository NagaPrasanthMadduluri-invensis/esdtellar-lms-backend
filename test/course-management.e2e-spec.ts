/**
 * Course management backend (brief 2026-12-11, items 1, 2, 3, 5, 6):
 * public_id on the single-course reads, certificate on/off and learning
 * objectives, the text lesson, the lesson completion method and custom course
 * completion rules. See specs/course-management.md.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent, type Person } from './helpers';
import { assign, buildCourse, eventually, notificationsOf, ok } from './support/2';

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

    it('a course with certificate_enabled = false completes without a certificate, notified once', async () => {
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
      // Still told once, though no certificate is issued.
      const n = await eventually(() => notificationsOf(me.id, 'course_completed'), (v) => v.length > 0);
      expect(n).toHaveLength(1);
      expect(await notificationsOf(me.id, 'certificate_issued')).toHaveLength(0);
    });
  });

  describe('item 2: text / article lessons', () => {
    it('creates, edits, publishes and completes a text lesson; script and handlers are stripped', async () => {
      const course = await buildCourse(adminA, { lessons: 0 });
      const bad = '<h2>Intro</h2><p onclick="steal()">Hello<script>alert(1)</script></p><img src="https://tracker.test/p.gif"><a href="javascript:alert(1)">x</a>';
      const c = await adminA.post(`/api/admin/courses/${course.id}/lessons`).send({
        title: 'Article', content_type: 'text', module_id: course.moduleId, duration_minutes: 5, body_html: bad,
      });
      expect(c.status).toBe(201);
      const lesson = c.body.lesson;
      expect(lesson.contentType).toBe('text');
      expect(lesson.bodyHtml).toContain('<h2>Intro</h2>');
      expect(lesson.bodyHtml).toContain('<p>Hello</p>');
      expect(lesson.bodyHtml).not.toMatch(/script|onclick|tracker|javascript/);

      // Partial edit keeps the body; a new body is sanitised too.
      const t = await adminA.put(`/api/admin/lessons/${lesson.id}`).send({ title: 'Article 2' }).expect(200);
      expect(t.body.lesson.bodyHtml).toBe(lesson.bodyHtml);
      const e = await adminA.put(`/api/admin/lessons/${lesson.id}`).send({ body_html: '<p>New <b>body</b><iframe src="https://e.test"></iframe></p>' }).expect(200);
      expect(e.body.lesson.bodyHtml).toBe('<p>New <b>body</b></p>');

      const listed = await adminA.get(`/api/admin/courses/${course.id}/lessons`).expect(200);
      expect(listed.body.lessons.find((l: { id: number }) => l.id === lesson.id).body_html).toBe('<p>New <b>body</b></p>');

      const { me, agent } = await freshLearner(app, adminA);
      await assign(adminA, course.id, [me.id]);
      const read = await agent.get(`/api/learner/lessons/${lesson.id}`).expect(200);
      expect(read.body.lesson).toEqual(expect.objectContaining({ content_type: 'text', body_html: '<p>New <b>body</b></p>', duration_minutes: 5 }));
      await agent.post(`/api/learner/lessons/${lesson.id}/complete`).expect((r) => ok(r));
      const d = await agent.get(`/api/learner/courses/${course.id}`).expect(200);
      expect(d.body.enrollment.status).toBe('completed');
      expect(await dbQuery('SELECT id FROM certificates WHERE user_id = $1 AND course_id = $2', [me.id, course.id])).toHaveLength(1);
    });

    it('requires a body and a duration; an all-script body is empty', async () => {
      const course = await buildCourse(adminA, { lessons: 0 });
      const url = `/api/admin/courses/${course.id}/lessons`;
      await adminA.post(url).send({ title: 'T', content_type: 'text', duration_minutes: 5 }).expect(422);
      await adminA.post(url).send({ title: 'T', content_type: 'text', duration_minutes: 5, body_html: '<script>x()</script>' }).expect(422);
      await adminA.post(url).send({ title: 'T', content_type: 'text', body_html: '<p>Hi</p>' }).expect(422);
      await adminA.post(url).send({ title: 'T', content_type: 'text', duration_minutes: 5, body_html: 'x'.repeat(50_001) }).expect(400);
      const ok201 = await adminA.post(url).send({ title: 'T', content_type: 'text', duration_minutes: 5, body_html: '<p>Hi</p>' }).expect(201);
      // Changing the type away from text drops the body.
      const moved = await adminA.put(`/api/admin/lessons/${ok201.body.lesson.id}`).send({ content_type: 'link', content_url: 'https://example.test/x' }).expect(200);
      expect(moved.body.lesson.bodyHtml).toBeNull();
    });
  });

  describe('item 5: lesson completion method', () => {
    it('existing lessons behave as before: null method, default reported, completion accepted', async () => {
      const course = await buildCourse(adminA, { lessons: 1 });
      const listed = await adminA.get(`/api/admin/courses/${course.id}/lessons`).expect(200);
      expect(listed.body.lessons[0]).toEqual(expect.objectContaining({ completion_method: null, completion_threshold: null, completion_method_effective: 'opened' }));
      const { me, agent } = await freshLearner(app, adminA);
      await assign(adminA, course.id, [me.id]);
      const read = await agent.get(`/api/learner/lessons/${course.lessonIds[0]}`).expect(200);
      expect(read.body.lesson).toEqual(expect.objectContaining({ completion_method: 'opened', completion_threshold: null }));
      await agent.post(`/api/learner/lessons/${course.lessonIds[0]}/complete`).expect(200);
    });

    it('a video lesson set to 90% only completes at 90% watched', async () => {
      const course = await buildCourse(adminA, { lessons: 0 });
      const c = await adminA.post(`/api/admin/courses/${course.id}/lessons`).send({
        title: 'Video', content_type: 'video', content_url: 'https://example.test/v.mp4', module_id: course.moduleId,
        completion_method: 'viewed_percent', completion_threshold: 90,
      }).expect(201);
      const lessonId = c.body.lesson.id;
      expect(c.body.lesson).toEqual(expect.objectContaining({ completionMethod: 'viewed_percent', completionThreshold: 90 }));
      // The measured length an uploaded file would have reported.
      await dbQuery('UPDATE lessons SET video_duration_seconds = 100 WHERE id = $1', [lessonId]);

      const { me, agent } = await freshLearner(app, adminA);
      await assign(adminA, course.id, [me.id]);
      await agent.get(`/api/learner/lessons/${lessonId}`).expect(200);
      await agent.post(`/api/learner/lessons/${lessonId}/video-progress`).send({ watchedSeconds: 89, positionSeconds: 89 }).expect(200);
      const early = await agent.post(`/api/learner/lessons/${lessonId}/complete`);
      expect(early.status).toBe(409);
      expect(early.body).toEqual(expect.objectContaining({ code: 'LESSON_COMPLETION_NOT_MET', message: expect.stringMatching(/90%/) }));
      expect(await dbQuery('SELECT 1 FROM user_lesson_completions WHERE user_id = $1 AND lesson_id = $2', [me.id, lessonId])).toHaveLength(0);

      await agent.post(`/api/learner/lessons/${lessonId}/video-progress`).send({ watchedSeconds: 90, positionSeconds: 90 }).expect(200);
      await agent.post(`/api/learner/lessons/${lessonId}/complete`).expect(200);
      expect(await dbQuery('SELECT 1 FROM user_lesson_completions WHERE user_id = $1 AND lesson_id = $2', [me.id, lessonId])).toHaveLength(1);
    });

    it('time_spent on a document counts from the first open', async () => {
      const course = await buildCourse(adminA, { lessons: 0 });
      const c = await adminA.post(`/api/admin/courses/${course.id}/lessons`).send({
        title: 'Doc', content_type: 'link', content_url: 'https://example.test/d', duration_minutes: 5, module_id: course.moduleId,
        completion_method: 'time_spent', completion_threshold: 3,
      }).expect(201);
      const lessonId = c.body.lesson.id;
      const { me, agent } = await freshLearner(app, adminA);
      await assign(adminA, course.id, [me.id]);
      // Never opened: refused.
      expect((await agent.post(`/api/learner/lessons/${lessonId}/complete`)).status).toBe(409);
      await agent.get(`/api/learner/lessons/${lessonId}`).expect(200);
      expect((await agent.post(`/api/learner/lessons/${lessonId}/complete`)).status).toBe(409);
      await dbQuery("UPDATE lesson_views SET first_opened_at = now() - interval '4 minutes' WHERE user_id = $1 AND lesson_id = $2", [me.id, lessonId]);
      await agent.post(`/api/learner/lessons/${lessonId}/complete`).expect(200);
    });

    it('validates method against type and threshold; a type change resets an impossible method', async () => {
      const course = await buildCourse(adminA, { lessons: 0 });
      const url = `/api/admin/courses/${course.id}/lessons`;
      const base = { title: 'L', content_type: 'link', content_url: 'https://example.test/x', duration_minutes: 5 };
      await adminA.post(url).send({ ...base, completion_method: 'viewed_percent', completion_threshold: 50 }).expect(422);
      await adminA.post(url).send({ ...base, completion_method: 'package_reported' }).expect(422);
      await adminA.post(url).send({ ...base, completion_method: 'time_spent' }).expect(422);
      await adminA.post(url).send({ ...base, completion_method: 'time_spent', completion_threshold: 601 }).expect(422);
      await adminA.post(url).send({ ...base, completion_method: 'whenever' }).expect(400);
      const manual = await adminA.post(url).send({ ...base, completion_method: 'manual', completion_threshold: 7 }).expect(201);
      expect(manual.body.lesson).toEqual(expect.objectContaining({ completionMethod: 'manual', completionThreshold: null }));

      const v = await adminA.post(url).send({ title: 'V', content_type: 'video', content_url: 'https://example.test/v.mp4', completion_method: 'viewed_percent', completion_threshold: 80 }).expect(201);
      // A title edit keeps it.
      const kept = await adminA.put(`/api/admin/lessons/${v.body.lesson.id}`).send({ title: 'V2' }).expect(200);
      expect(kept.body.lesson).toEqual(expect.objectContaining({ completionMethod: 'viewed_percent', completionThreshold: 80 }));
      // Becoming a link: viewed_percent no longer fits, so it falls back to the default.
      const moved = await adminA.put(`/api/admin/lessons/${v.body.lesson.id}`).send({ content_type: 'link', duration_minutes: 5 }).expect(200);
      expect(moved.body.lesson).toEqual(expect.objectContaining({ completionMethod: null, completionThreshold: null }));
      // Clearing explicitly.
      const cleared = await adminA.put(`/api/admin/lessons/${manual.body.lesson.id}`).send({ completion_method: null }).expect(200);
      expect(cleared.body.lesson.completionMethod).toBeNull();
    });
  });

  describe('item 6: custom course completion rules', () => {
    const complete = (agent: Agent, lessonId: number) => agent.post(`/api/learner/lessons/${lessonId}/complete`).expect((r) => ok(r));
    const certs = (userId: number, courseId: number) => dbQuery('SELECT id FROM certificates WHERE user_id = $1 AND course_id = $2', [userId, courseId]);

    it('validates the rule and round-trips it; omitted keeps it', async () => {
      const course = await buildCourse(adminA, { lessons: 1 });
      const url = `/api/admin/courses/${course.id}`;
      const put = await adminA.put(url).send({ name: course.name, completion_rule: { lessons: { percent: 80 }, assessments: [] } }).expect(200);
      expect(put.body.course.completion_rule).toEqual({ lessons: { percent: 80 }, assessments: [] });
      const kept = await adminA.put(url).send({ name: course.name }).expect(200);
      expect(kept.body.course.completion_rule).toEqual({ lessons: { percent: 80 }, assessments: [] });
      expect((await adminA.get(url).expect(200)).body.course.completion_rule).toEqual({ lessons: { percent: 80 }, assessments: [] });

      await adminA.put(url).send({ name: course.name, completion_rule: { lessons: { percent: 0 } } }).expect(422);
      await adminA.put(url).send({ name: course.name, completion_rule: { lesson: 'all' } }).expect(422);
      await adminA.put(url).send({ name: course.name, completion_rule: 'all' }).expect(400);
      const bad = await adminA.put(url).send({ name: course.name, completion_rule: { assessments: [{ assessment_id: 999999, min_score: 70 }] } });
      expect(bad.status).toBe(422);
      expect(bad.body.message).toMatch(/not part of this course/);

      const cleared = await adminA.put(url).send({ name: course.name, completion_rule: null }).expect(200);
      expect(cleared.body.course.completion_rule).toBeNull();
    });

    it('with 80% of lessons a learner completes at 80%, and every side effect fires exactly once', async () => {
      const course = await buildCourse(adminA, { lessons: 5, extra: { completion_rule: { lessons: { percent: 80 } } } });
      const { me, agent } = await freshLearner(app, adminA);
      await assign(adminA, course.id, [me.id]);
      const before = await agent.get('/api/learner/leaderboard').expect(200);
      const pointsBefore = before.body.me?.allTimePoints ?? 0;

      for (const id of course.lessonIds.slice(0, 3)) await complete(agent, id);
      expect(await certs(me.id, course.id)).toHaveLength(0);
      expect((await agent.get(`/api/learner/courses/${course.id}`).expect(200)).body.enrollment.status).toBe('active');

      await complete(agent, course.lessonIds[3]); // 4 of 5 = 80%
      expect(await certs(me.id, course.id)).toHaveLength(1);
      const d = await agent.get(`/api/learner/courses/${course.id}`).expect(200);
      expect(d.body.enrollment).toEqual(expect.objectContaining({ status: 'completed', progress_percentage: 100 }));
      const list = await agent.get('/api/learner/courses').expect(200);
      expect(JSON.stringify(list.body)).toContain(course.name);

      // The fifth lesson and a repeat change nothing.
      await complete(agent, course.lessonIds[4]);
      await complete(agent, course.lessonIds[4]);
      expect(await certs(me.id, course.id)).toHaveLength(1);
      const n = await eventually(() => notificationsOf(me.id, 'course_completed'), (v) => v.length > 0);
      expect(n).toHaveLength(1);
      expect(await notificationsOf(me.id, 'certificate_issued')).toHaveLength(1);
      expect(await dbQuery('SELECT by_rule FROM course_completions WHERE user_id = $1 AND course_id = $2', [me.id, course.id])).toEqual([{ by_rule: true }]);
      // Course completed (100) + finished early (75), once.
      const after = await agent.get('/api/learner/leaderboard').expect(200);
      expect(after.body.me.allTimePoints - pointsBefore).toBe(175);
    });

    it('a changed rule applies to new completions only: tightening never revokes, loosening completes at the next lesson', async () => {
      const course = await buildCourse(adminA, { lessons: 5, extra: { completion_rule: { lessons: { percent: 60 } } } });
      const done = await freshLearner(app, adminA);
      const midway = await freshLearner(app, adminA);
      await assign(adminA, course.id, [done.me.id, midway.me.id]);
      for (const id of course.lessonIds.slice(0, 3)) await complete(done.agent, id); // 60%: complete
      for (const id of course.lessonIds.slice(0, 2)) await complete(midway.agent, id); // 40%
      expect(await certs(done.me.id, course.id)).toHaveLength(1);

      // Tighten to every lesson: the completed learner stays completed.
      await adminA.put(`/api/admin/courses/${course.id}`).send({ name: course.name, completion_rule: { lessons: 'all' } }).expect(200);
      expect((await done.agent.get(`/api/learner/courses/${course.id}`).expect(200)).body.enrollment.status).toBe('completed');
      await complete(midway.agent, course.lessonIds[2]); // 60%, but the rule is now all
      expect(await certs(midway.me.id, course.id)).toHaveLength(0);
      expect((await midway.agent.get(`/api/learner/courses/${course.id}`).expect(200)).body.enrollment.status).toBe('active');

      // Loosen to 80%: the midway learner completes at their next lesson.
      await adminA.put(`/api/admin/courses/${course.id}`).send({ name: course.name, completion_rule: { lessons: { percent: 80 } } }).expect(200);
      await complete(midway.agent, course.lessonIds[3]);
      expect(await certs(midway.me.id, course.id)).toHaveLength(1);

      // Removing the rule keeps both recorded completions.
      await adminA.put(`/api/admin/courses/${course.id}`).send({ name: course.name, completion_rule: null }).expect(200);
      for (const p of [done, midway]) {
        expect((await p.agent.get(`/api/learner/courses/${course.id}`).expect(200)).body.enrollment.status).toBe('completed');
      }
    });

    it('setting a rule on a default-rule course keeps learners already complete under the default rule', async () => {
      const course = await buildCourse(adminA, { lessons: 2 });
      const { me, agent } = await freshLearner(app, adminA);
      await assign(adminA, course.id, [me.id]);
      for (const id of course.lessonIds) await complete(agent, id);
      expect(await certs(me.id, course.id)).toHaveLength(1);
      // A rule demanding a score on an assessment that will be added later.
      await adminA.put(`/api/admin/courses/${course.id}`).send({ name: course.name, completion_rule: { lessons: 'all', assessments: 'all' } }).expect(200);
      expect(await dbQuery('SELECT by_rule FROM course_completions WHERE user_id = $1 AND course_id = $2', [me.id, course.id])).toEqual([{ by_rule: true }]);
      // A new lesson would revoke a default-rule completion; a recorded one stands.
      await adminA.post(`/api/admin/modules/${course.moduleId}/lessons`).send({ title: 'Late', content_type: 'link', content_url: 'https://example.test/late', duration_minutes: 5 }).expect(201);
      expect((await agent.get(`/api/learner/courses/${course.id}`).expect(200)).body.enrollment.status).toBe('completed');
    });
  });

  describe('item 6: assessment requirements', () => {
    type Q = { id: number; options: { id: number; option_text: string }[] };
    it('a min_score below the pass mark completes on a non-passing attempt; an unmet one does not', async () => {
      const course = await buildCourse(adminA, { lessons: 1 });
      const { body: { assessment: a } } = await adminA.post(`/api/admin/courses/${course.id}/assessments`).send({ title: 'Final', passing_score: 80 }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({ question_text: 'Capital of France?', question_type: 'mcq', options: [{ option_text: 'Paris', is_correct: true }, { option_text: 'Rome' }] }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({ question_text: 'Sky is blue', question_type: 'truefalse', options: [{ option_text: 'True', is_correct: true }, { option_text: 'False' }] }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/attach`).expect(200);
      await adminA.put(`/api/admin/courses/${course.id}`).send({ name: course.name, completion_rule: { assessments: [{ assessment_id: a.id, min_score: 50 }] } }).expect(200);
      const [{ public_id: pub }] = await dbQuery('SELECT public_id FROM assessments WHERE id = $1', [a.id]);

      const { me, agent } = await freshLearner(app, adminA);
      await assign(adminA, course.id, [me.id]);
      await agent.post(`/api/learner/lessons/${course.lessonIds[0]}/complete`).expect((r) => ok(r));
      expect(await dbQuery('SELECT id FROM certificates WHERE user_id = $1 AND course_id = $2', [me.id, course.id])).toHaveLength(0);

      const view = await agent.get(`/api/learner/assessments/${pub}`).expect(200);
      const [q1, q2] = view.body.questions as Q[];
      const opt = (q: Q, t: string) => q.options.find((o) => o.option_text === t)!.id;
      // 0% — below min_score: nothing.
      await agent.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: q1.id, selected_option_id: opt(q1, 'Rome') }, { question_id: q2.id, selected_option_id: opt(q2, 'False') }] }).expect(200);
      expect(await dbQuery('SELECT id FROM certificates WHERE user_id = $1 AND course_id = $2', [me.id, course.id])).toHaveLength(0);
      // 50% — fails the assessment's 80% pass mark, meets the rule's 50.
      const half = await agent.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: q1.id, selected_option_id: opt(q1, 'Paris') }, { question_id: q2.id, selected_option_id: opt(q2, 'False') }] }).expect(200);
      expect(half.body.result).toEqual(expect.objectContaining({ percentage: 50, is_passed: false }));
      expect(await dbQuery('SELECT id FROM certificates WHERE user_id = $1 AND course_id = $2', [me.id, course.id])).toHaveLength(1);
      expect((await agent.get(`/api/learner/courses/${course.id}`).expect(200)).body.enrollment.status).toBe('completed');
    });
  });
});
