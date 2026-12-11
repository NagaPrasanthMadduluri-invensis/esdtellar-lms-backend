/**
 * Ordering and Free text questions (course management brief item 8, 0111):
 * building both, taking them, ordering scored all or nothing, free text
 * waiting in pending_review until an admin or trainer grades it, and the
 * course completing once, after the grade.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { authenticator } from 'otplib';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, uniq, type Agent, type OrgFixture } from './helpers';
import { assign, buildCourse, eventually, limitedAdmin, notificationsOf } from './support/2';

type Opt = { id: number; option_text: string; correct_position?: number | null; is_correct?: number };

/** A person on a fresh role of `portal` holding only `permissions`, signed in. */
async function roleHolder(app: NestExpressApplication, orgAdmin: Agent, org: OrgFixture, portal: string, permissions: string[]) {
  const key = uniq('cmc').replace(/-/g, '_');
  const [role] = await dbQuery<{ id: number }>(
    "INSERT INTO roles (organization_id, key, label, portal, scope, is_system) VALUES ($1, $2, $3, $4, 'self', false) RETURNING id",
    [org.id, key, `Role ${key}`, portal],
  );
  for (const p of permissions) await dbQuery('INSERT INTO role_permissions (role_id, permission) VALUES ($1, $2)', [role.id, p]);
  const person = await newPerson(orgAdmin, org, 'learner', { role_id: role.id });
  let agent = await signIn(app, person);
  // A role holding an admin permission must enrol a second factor first.
  const setup = await agent.post('/api/auth/mfa/setup').send({ method: 'totp' });
  if (setup.status < 300 && setup.body.secret) {
    await agent.post('/api/auth/mfa/enable').send({ code: authenticator.generate(setup.body.secret) }).expect((r) => expect(r.status).toBeLessThan(300));
    person.totp = setup.body.secret;
    agent = await signIn(app, person);
  }
  return { agent, person };
}

describe('assessment question types: ordering and free text', () => {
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

  /** A course with one lesson, an assigned new learner, and an assessment (not yet Live). */
  async function setup(passing = 60) {
    const c = await buildCourse(adminA);
    const p = await newPerson(adminA, fx.A);
    const me = await signIn(app, p);
    await assign(adminA, c.id, [p.id]);
    const { body: { assessment: a } } = await adminA.post(`/api/admin/courses/${c.id}/assessments`).send({ title: 'Final', passing_score: passing }).expect(201);
    const [{ public_id: pub }] = await dbQuery('SELECT public_id FROM assessments WHERE id = $1', [a.id]);
    return { c, p, me, a, pub: pub as string };
  }

  const certificates = (userId: number, courseId: number) =>
    dbQuery('SELECT id FROM certificates WHERE user_id = $1 AND course_id = $2', [userId, courseId]);

  describe('ordering', () => {
    it('builds with positions, refuses a bad set, and the admin read carries the key in order', async () => {
      const { a } = await setup();
      const add = (q: object) => adminA.post(`/api/admin/assessments/${a.id}/questions`).send(q);
      await add({ question_text: 'one item', question_type: 'ordering', options: [{ option_text: 'A' }] }).expect(400);
      await add({ question_text: 'some positions', question_type: 'ordering', options: [{ option_text: 'A', correct_position: 1 }, { option_text: 'B' }] }).expect(400);
      await add({ question_text: 'gap', question_type: 'ordering', options: [{ option_text: 'A', correct_position: 1 }, { option_text: 'B', correct_position: 3 }] }).expect(400);
      await add({ question_text: 'zero', question_type: 'ordering', options: [{ option_text: 'A', correct_position: 0 }, { option_text: 'B', correct_position: 1 }] }).expect(400);

      const made = await add({
        question_text: 'Put the steps in order',
        question_type: 'ordering',
        options: [{ option_text: 'Deploy', correct_position: 3 }, { option_text: 'Build', correct_position: 1 }, { option_text: 'Test', correct_position: 2 }],
      }).expect(201);
      expect(made.body.question).toEqual(expect.objectContaining({ question_type: 'ordering', correct_answer: null, model_answer: null, max_length: null }));
      const got = await adminA.get(`/api/admin/assessments/${a.id}`).expect(200);
      const q = got.body.questions[0];
      expect(q.options.map((o: Opt) => [o.option_text, o.correct_position])).toEqual([['Build', 1], ['Test', 2], ['Deploy', 3]]);

      // No positions sent: the order sent is the right order. Edit keeps option ids.
      const ids = (q.options as Opt[]).map((o) => o.id).sort((x, y) => x - y);
      const ed = await adminA.put(`/api/admin/questions/${q.id}`).send({
        question_text: 'Put the steps in order', question_type: 'ordering',
        options: [{ option_text: 'Plan' }, { option_text: 'Build' }, { option_text: 'Ship' }],
      }).expect(200);
      expect(ed.body.question.options.map((o: Opt) => [o.option_text, o.correct_position])).toEqual([['Plan', 1], ['Build', 2], ['Ship', 3]]);
      expect((ed.body.question.options as Opt[]).map((o) => o.id).sort((x, y) => x - y)).toEqual(ids);
      const rows = await dbQuery('SELECT option_text, correct_position, is_correct FROM assessment_options WHERE question_id = $1 ORDER BY correct_position', [q.id]);
      expect(rows).toEqual([
        { option_text: 'Plan', correct_position: 1, is_correct: 0 },
        { option_text: 'Build', correct_position: 2, is_correct: 0 },
        { option_text: 'Ship', correct_position: 3, is_correct: 0 },
      ]);

      // Turning it into a multiple choice clears the positions.
      await adminA.put(`/api/admin/questions/${q.id}`).send({ question_text: 'Pick', question_type: 'mcq', options: [{ option_text: 'Plan', is_correct: true }, { option_text: 'Build' }, { option_text: 'Ship' }] }).expect(200);
      expect(await dbQuery('SELECT id FROM assessment_options WHERE question_id = $1 AND correct_position IS NOT NULL', [q.id])).toHaveLength(0);
    });

    it('the learner never sees the positions, and only the whole sequence scores', async () => {
      const { c, p, me, a, pub } = await setup(100);
      await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({
        question_text: 'Order the planets from the sun', question_type: 'ordering',
        options: [{ option_text: 'Venus' }, { option_text: 'Earth' }, { option_text: 'Mars' }, { option_text: 'Jupiter' }],
      }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/attach`).expect(200);
      await me.post(`/api/learner/lessons/${c.lessonIds[0]}/complete`).expect((r) => expect(r.status).toBeLessThan(300));

      const view = await me.get(`/api/learner/assessments/${pub}`).expect(200);
      const q = view.body.questions[0];
      expect(JSON.stringify(view.body)).not.toContain('correct_position');
      // A neutral (alphabetical) order, not the stored one.
      expect(q.options.map((o: Opt) => o.option_text)).toEqual(['Earth', 'Jupiter', 'Mars', 'Venus']);
      const id = (t: string) => (q.options as Opt[]).find((o) => o.option_text === t)!.id;

      const swapped = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: q.id, ordered_option_ids: [id('Venus'), id('Mars'), id('Earth'), id('Jupiter')] }] }).expect(200);
      expect(swapped.body.result).toEqual(expect.objectContaining({ score: 0, is_passed: false, status: 'graded', pending_review: false }));
      const short = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: q.id, ordered_option_ids: [id('Venus'), id('Earth'), id('Mars')] }] }).expect(200);
      expect(short.body.result.score).toBe(0);
      expect(await certificates(p.id, c.id)).toHaveLength(0);

      const right = [id('Venus'), id('Earth'), id('Mars'), id('Jupiter')];
      const pass = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: q.id, ordered_option_ids: right }] }).expect(200);
      expect(pass.body.result).toEqual(expect.objectContaining({ score: 1, percentage: 100, is_passed: true }));
      expect(pass.body.result.questions_review[0]).toEqual(expect.objectContaining({ correct_order: right, selected_order: right, is_correct: true }));
      expect(await certificates(p.id, c.id)).toHaveLength(1);
      const [stored] = await dbQuery('SELECT answer_text, selected_option_id FROM user_assessment_answers x JOIN user_assessment_attempts t ON t.id = x.attempt_id WHERE t.id = $1', [pass.body.result.attempt_id]);
      expect(stored).toEqual({ answer_text: JSON.stringify(right), selected_option_id: right[0] });
    });
  });

  describe('free text', () => {
    it('builds with a model answer and a cap; PUT omitting them keeps them; bad caps are 400', async () => {
      const { a } = await setup();
      const add = (q: object) => adminA.post(`/api/admin/assessments/${a.id}/questions`).send(q);
      await add({ question_text: 'x', question_type: 'freetext', max_length: 0 }).expect(400);
      await add({ question_text: 'x', question_type: 'freetext', max_length: 5001 }).expect(400);
      await add({ question_text: 'x', question_type: 'freetext', model_answer: 'm'.repeat(5001) }).expect(400);

      const plain = await add({ question_text: 'Why?', question_type: 'freetext' }).expect(201);
      expect(plain.body.question).toEqual(expect.objectContaining({ question_type: 'freetext', model_answer: null, max_length: 2000, correct_answer: null, options: [] }));
      const made = await add({ question_text: 'Explain', question_type: 'freetext', model_answer: 'Because of X', max_length: 300, correct_answer: 'ignored' }).expect(201);
      expect(made.body.question).toEqual(expect.objectContaining({ model_answer: 'Because of X', max_length: 300, correct_answer: null }));

      const ed = await adminA.put(`/api/admin/questions/${made.body.question.id}`).send({ question_text: 'Explain why', question_type: 'freetext' }).expect(200);
      expect(ed.body.question).toEqual(expect.objectContaining({ question_text: 'Explain why', model_answer: 'Because of X', max_length: 300 }));
      const cleared = await adminA.put(`/api/admin/questions/${made.body.question.id}`).send({ question_text: 'Explain why', question_type: 'freetext', model_answer: null, max_length: 50 }).expect(200);
      expect(cleared.body.question).toEqual(expect.objectContaining({ model_answer: null, max_length: 50 }));
    });

    it('stays pending until graded, then completes the course once; the grade is refused twice', async () => {
      const { c, p, me, a, pub } = await setup(60);
      const { body: { question: mcq } } = await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({
        question_text: 'Capital of France?', question_type: 'mcq',
        options: [{ option_text: 'Paris', is_correct: true }, { option_text: 'Rome' }],
      }).expect(201);
      const { body: { question: ft } } = await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({
        question_text: 'Why is Paris the capital?', question_type: 'freetext', model_answer: 'SECRET-MODEL-ANSWER', max_length: 40,
      }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/attach`).expect(200);
      await me.post(`/api/learner/lessons/${c.lessonIds[0]}/complete`).expect((r) => expect(r.status).toBeLessThan(300));

      // The learner's read carries neither key.
      const view = await me.get(`/api/learner/assessments/${pub}`).expect(200);
      expect(JSON.stringify(view.body)).not.toContain('SECRET-MODEL-ANSWER');
      const vft = view.body.questions.find((q: { id: number }) => q.id === ft.id);
      expect(vft).not.toHaveProperty('model_answer');
      expect(vft.max_length).toBe(40);
      const paris = (view.body.questions.find((q: { id: number }) => q.id === mcq.id).options as Opt[]).find((o) => o.option_text === 'Paris')!.id;

      // Over the question's cap: refused, nothing recorded.
      await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: ft.id, answer: 'x'.repeat(41) }] }).expect(400);
      expect(await dbQuery('SELECT id FROM user_assessment_attempts WHERE user_id = $1', [p.id])).toHaveLength(0);

      const sub = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: mcq.id, selected_option_id: paris }, { question_id: ft.id, answer: '  History and the river.  ' }] }).expect(200);
      expect(sub.body.result).toEqual(expect.objectContaining({ score: 1, total_questions: 2, percentage: 50, is_passed: false, status: 'pending_review', pending_review: true }));
      expect(JSON.stringify(sub.body)).not.toContain('SECRET-MODEL-ANSWER');
      const attemptId = sub.body.result.attempt_id as number;
      expect(await certificates(p.id, c.id)).toHaveLength(0);
      const [row] = await dbQuery('SELECT status, is_passed FROM user_assessment_attempts WHERE id = $1', [attemptId]);
      expect(row).toEqual({ status: 'pending_review', is_passed: 0 });

      // The learner sees it waiting, with no provisional best score.
      const list = await me.get('/api/learner/assessments').expect(200);
      expect(list.body.assessments.find((x: { id: number }) => x.id === a.id)).toEqual(expect.objectContaining({ has_pending_review: true, has_passed: false, best_score: null }));
      const attempts = await me.get(`/api/learner/assessments/${pub}/attempts`).expect(200);
      expect(attempts.body.attempts[0]).toEqual(expect.objectContaining({ status: 'pending_review' }));
      const review = await me.get(`/api/learner/assessments/${pub}/attempts/${attemptId}`).expect(200);
      expect(review.body.attempt).toEqual(expect.objectContaining({ id: attemptId, status: 'pending_review', is_passed: false }));
      expect(review.body.attempt).not.toHaveProperty('learner');
      expect(review.body.answers.find((x: { question_id: number }) => x.question_id === ft.id)).toEqual(expect.objectContaining({ is_pending: true, is_correct: null, model_answer: null, answer_text: 'History and the river.' }));
      expect(JSON.stringify(review.body)).not.toContain('SECRET-MODEL-ANSWER');
      // Someone else's attempt is not theirs to read.
      await learnerA.get(`/api/learner/assessments/${pub}/attempts/${attemptId}`).expect(404);

      // The queue: this org's admin sees it, another org's does not; a learner is refused.
      const queue = await adminA.get('/api/admin/assessment-attempts/pending').expect(200);
      const item = queue.body.attempts.find((x: { id: number }) => x.id === attemptId);
      expect(item).toEqual(expect.objectContaining({
        status: 'pending_review', answers_to_grade: 1, percentage: 50,
        learner: expect.objectContaining({ id: p.id, email: p.email }),
        assessment: expect.objectContaining({ id: a.id, public_id: pub }),
        course: expect.objectContaining({ id: c.id, name: c.name }),
      }));
      const byCourse = await adminA.get(`/api/admin/assessment-attempts/pending?course_id=${c.publicId}`).expect(200);
      expect(byCourse.body.attempts.map((x: { id: number }) => x.id)).toEqual([attemptId]);
      const byAssessment = await adminA.get(`/api/admin/assessment-attempts/pending?assessment_id=${a.id}`).expect(200);
      expect(byAssessment.body.attempts.map((x: { id: number }) => x.id)).toEqual([attemptId]);
      const queueB = await adminB.get('/api/admin/assessment-attempts/pending').expect(200);
      expect(queueB.body.attempts.some((x: { id: number }) => x.id === attemptId)).toBe(false);
      await me.get('/api/admin/assessment-attempts/pending').expect(403);
      await adminB.get(`/api/admin/assessment-attempts/${attemptId}`).expect(404);
      await adminB.post(`/api/admin/assessment-attempts/${attemptId}/grade`).send({ answers: [{ question_id: ft.id, is_correct: true }] }).expect(404);

      // The grader's view carries the model answer and the learner's text.
      const detail = await adminA.get(`/api/admin/assessment-attempts/${attemptId}`).expect(200);
      expect(detail.body.attempt).toEqual(expect.objectContaining({ status: 'pending_review', learner: expect.objectContaining({ id: p.id }) }));
      expect(detail.body.answers.find((x: { question_id: number }) => x.question_id === ft.id)).toEqual(expect.objectContaining({
        answer_text: 'History and the river.', model_answer: 'SECRET-MODEL-ANSWER', needs_grading: true, max_length: 40,
      }));
      expect(detail.body.answers.find((x: { question_id: number }) => x.question_id === mcq.id)).toEqual(expect.objectContaining({ needs_grading: false, is_correct: true }));

      // Bad grades change nothing.
      await adminA.post(`/api/admin/assessment-attempts/${attemptId}/grade`).send({ answers: [] }).expect(400);
      await adminA.post(`/api/admin/assessment-attempts/${attemptId}/grade`).send({ answers: [{ question_id: mcq.id, is_correct: true }] }).expect(400);
      await adminA.post(`/api/admin/assessment-attempts/${attemptId}/grade`).send({ answers: [{ question_id: ft.id }] }).expect(400);
      expect((await dbQuery('SELECT status FROM user_assessment_attempts WHERE id = $1', [attemptId]))[0].status).toBe('pending_review');

      // Graded right: 100%, passed, the course completes, exactly once.
      const graded = await adminA.post(`/api/admin/assessment-attempts/${attemptId}/grade`).send({
        answers: [{ question_id: ft.id, is_correct: true, feedback: 'Good reasoning.' }], feedback: 'Well done.',
      }).expect(200);
      expect(graded.body.attempt).toEqual(expect.objectContaining({ id: attemptId, status: 'graded', score: 2, percentage: 100, is_passed: true, feedback: 'Well done.', graded_by: fx.A.admin.id }));
      expect(await certificates(p.id, c.id)).toHaveLength(1);
      const [after] = await dbQuery('SELECT status, is_passed, score, percentage, feedback, graded_by, graded_at IS NOT NULL AS stamped FROM user_assessment_attempts WHERE id = $1', [attemptId]);
      expect(after).toEqual({ status: 'graded', is_passed: 1, score: 2, percentage: 100, feedback: 'Well done.', graded_by: fx.A.admin.id, stamped: true });

      // A second grade is refused and fires nothing again.
      await adminA.post(`/api/admin/assessment-attempts/${attemptId}/grade`).send({ answers: [{ question_id: ft.id, is_correct: false }] }).expect(409);
      expect(await certificates(p.id, c.id)).toHaveLength(1);
      const done = await eventually(() => notificationsOf(p.id, 'course_completed'), (r) => r.length > 0);
      expect(done).toHaveLength(1);
      // Points: completion 100 + early 75 + perfect score 200, once.
      const lb = await me.get('/api/learner/leaderboard').expect(200);
      expect(lb.body.me.allTimePoints).toBe(375);

      // Off the queue; the learner now sees the verdict, the notes and the model answer.
      const queue2 = await adminA.get('/api/admin/assessment-attempts/pending').expect(200);
      expect(queue2.body.attempts.some((x: { id: number }) => x.id === attemptId)).toBe(false);
      const review2 = await me.get(`/api/learner/assessments/${pub}/attempts/${attemptId}`).expect(200);
      expect(review2.body.attempt).toEqual(expect.objectContaining({ status: 'graded', is_passed: true, feedback: 'Well done.' }));
      expect(review2.body.answers.find((x: { question_id: number }) => x.question_id === ft.id)).toEqual(expect.objectContaining({
        is_pending: false, is_correct: true, feedback: 'Good reasoning.', model_answer: 'SECRET-MODEL-ANSWER',
      }));
      const list2 = await me.get('/api/learner/assessments').expect(200);
      expect(list2.body.assessments.find((x: { id: number }) => x.id === a.id)).toEqual(expect.objectContaining({ has_pending_review: false, has_passed: true, best_score: 100 }));
    });

    it('a failing grade completes nothing; two graders racing get one 200 and one 409', async () => {
      const { c, p, me, a, pub } = await setup(60);
      const { body: { question: ft } } = await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({ question_text: 'Describe it', question_type: 'freetext' }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/attach`).expect(200);
      await me.post(`/api/learner/lessons/${c.lessonIds[0]}/complete`).expect((r) => expect(r.status).toBeLessThan(300));

      const first = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: ft.id, answer: 'Not much' }] }).expect(200);
      const failed = await adminA.post(`/api/admin/assessment-attempts/${first.body.result.attempt_id}/grade`).send({ answers: [{ question_id: ft.id, is_correct: false }] }).expect(200);
      expect(failed.body.attempt).toEqual(expect.objectContaining({ status: 'graded', score: 0, percentage: 0, is_passed: false }));
      expect(await certificates(p.id, c.id)).toHaveLength(0);

      // A blank answer has nothing to review: graded at once, and wrong.
      const blank = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: ft.id, answer: '   ' }] }).expect(200);
      expect(blank.body.result).toEqual(expect.objectContaining({ status: 'graded', is_passed: false }));

      const second = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: ft.id, answer: 'A full answer' }] }).expect(200);
      const id = second.body.result.attempt_id;
      const body = { answers: [{ question_id: ft.id, is_correct: true }] };
      const [r1, r2] = await Promise.all([
        adminA.post(`/api/admin/assessment-attempts/${id}/grade`).send(body),
        adminA.post(`/api/admin/assessment-attempts/${id}/grade`).send(body),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);
      expect(await certificates(p.id, c.id)).toHaveLength(1);
      const done = await eventually(() => notificationsOf(p.id, 'course_completed'), (r) => r.length > 0);
      expect(done).toHaveLength(1);
    });

    it('grading needs grade_assessments: a trainer role can be given it, an admin without it cannot grade', async () => {
      const { c, me, a, pub } = await setup(60);
      const { body: { question: ft } } = await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({ question_text: 'Explain', question_type: 'freetext' }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/attach`).expect(200);
      await me.post(`/api/learner/lessons/${c.lessonIds[0]}/complete`).expect((r) => expect(r.status).toBeLessThan(300));
      const sub = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: ft.id, answer: 'Mine' }] }).expect(200);
      const id = sub.body.result.attempt_id;

      const noGrade = (await limitedAdmin(app, adminA, fx.A, ['build_assessments'])).agent;
      await noGrade.get('/api/admin/assessment-attempts/pending').expect(403);
      await noGrade.get(`/api/admin/assessment-attempts/${id}`).expect(403);
      await noGrade.post(`/api/admin/assessment-attempts/${id}/grade`).send({ answers: [{ question_id: ft.id, is_correct: true }] }).expect(403);

      const plainTrainer = await signIn(app, fx.A.trainer);
      await plainTrainer.get('/api/admin/assessment-attempts/pending').expect(403);

      const { agent: grader, person } = await roleHolder(app, adminA, fx.A, 'trainer', ['grade_assessments']);
      const q = await grader.get('/api/admin/assessment-attempts/pending').expect(200);
      expect(q.body.attempts.some((x: { id: number }) => x.id === id)).toBe(true);
      const g = await grader.post(`/api/admin/assessment-attempts/${id}/grade`).send({ answers: [{ question_id: ft.id, is_correct: true }] }).expect(200);
      expect(g.body.attempt).toEqual(expect.objectContaining({ is_passed: true, graded_by: person.id }));
      // The extra reaches grading only, not the rest of the admin portal.
      await grader.get(`/api/admin/assessments/${a.id}`).expect(403);
    });

    it('a Live assessment with only auto-graded types behaves as before (no pending state)', async () => {
      const { me, a, pub } = await setup(60);
      const { body: { question } } = await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({ question_text: 'Capital of Italy?', question_type: 'fillblank', correct_answer: 'Rome' }).expect(201);
      await adminA.post(`/api/admin/assessments/${a.id}/attach`).expect(200);
      const r = await me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: question.id, answer: 'rome' }] }).expect(200);
      expect(r.body.result).toEqual(expect.objectContaining({ is_passed: true, status: 'graded', pending_review: false }));
      const [row] = await dbQuery('SELECT status FROM user_assessment_attempts WHERE id = $1', [r.body.result.attempt_id]);
      expect(row.status).toBe('graded');
    });

    it('the admin preview grades free text as pending and records nothing', async () => {
      const { a } = await setup(60);
      const { body: { question: ft } } = await adminA.post(`/api/admin/assessments/${a.id}/questions`).send({ question_text: 'Explain', question_type: 'freetext', model_answer: 'PREVIEW-MODEL' }).expect(201);
      const pv = await adminA.get(`/api/admin/assessments/${a.id}/preview`).expect(200);
      expect(JSON.stringify(pv.body)).not.toContain('PREVIEW-MODEL');
      const r = await adminA.post(`/api/admin/assessments/${a.id}/preview-attempt`).send({ answers: [{ question_id: ft.id, answer: 'An answer' }] }).expect(200);
      expect(r.body.result).toEqual(expect.objectContaining({ attempt_id: null, is_passed: false, status: 'pending_review', preview: true }));
      expect(await dbQuery('SELECT id FROM user_assessment_attempts WHERE assessment_id = $1', [a.id])).toHaveLength(0);
    });
  });
});
