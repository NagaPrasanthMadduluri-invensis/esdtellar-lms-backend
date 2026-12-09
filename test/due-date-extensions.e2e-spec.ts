/**
 * Due-date lock and "ask for more time" (run 2026-12-07-due-date-lock, 0098).
 *
 * A course past its STORED due date and unfinished is read-only for the
 * learner: lesson GET/complete, video progress, assessment GET/attempt answer
 * 403 COURSE_LOCKED_OVERDUE. The learner asks for more time (2 per assignment,
 * one pending); an admin holding assign_learning approves with a new date
 * (which unlocks) or declines.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { DatabaseService } from '@/database/database.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { RemindersRepository } from '@/modules/reminders/reminders.repository';
import { RemindersService } from '@/modules/reminders/reminders.service';

import { createTestApp } from './app';
import { INDIA_TODAY_SQL, dbQuery, fixtures, newPerson, signIn, type Agent, type Person } from './helpers';
import { assign, buildCourse, limitedAdmin, type BuiltCourse } from './support/2';
import { waitFor } from './support/5';

const REASON = 'I was on medical leave for two weeks.';

describe('due-date lock and more-time requests', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let noAssign: { agent: Agent; person: Person };
  let assigner: { agent: Agent; person: Person };

  const setDue = (userId: number, courseId: number, expr: string) =>
    dbQuery(
      `UPDATE user_course_assignments SET due_date = ${expr} WHERE user_id = $1 AND course_id = $2`,
      [userId, courseId],
    );
  const yesterday = `to_char(${INDIA_TODAY_SQL} - 1, 'YYYY-MM-DD')`;
  const isoIn = (days: number) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };

  /** A fresh learner on a fresh 2-lesson course with a live assessment, overdue since yesterday. */
  async function lockedCase(): Promise<{ person: Person; me: Agent; course: BuiltCourse; assessmentId: number }> {
    const person = await newPerson(adminA, fx.A);
    const course = await buildCourse(adminA, { lessons: 2 });
    const a = await adminA.post(`/api/admin/courses/${course.id}/assessments`).send({ title: 'Final quiz' }).expect(201);
    const assessmentId = Number(a.body.assessment?.id ?? a.body.id);
    await dbQuery('UPDATE assessments SET is_active = 1 WHERE id = $1', [assessmentId]);
    await assign(adminA, course.id, [person.id]);
    await setDue(person.id, course.id, yesterday);
    const me = await signIn(app, person);
    return { person, me, course, assessmentId };
  }

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    noAssign = await limitedAdmin(app, adminA, fx.A, ['view_employees']);
    assigner = await limitedAdmin(app, adminA, fx.A, ['assign_learning']);
  });
  afterAll(async () => { await app.close(); });

  it('locks progress writes and lesson/assessment opening, but the course page stays readable', async () => {
    const { me, course, assessmentId } = await lockedCase();
    const lesson = course.lessonIds[0];

    for (const r of [
      await me.get(`/api/learner/lessons/${lesson}`),
      await me.post(`/api/learner/lessons/${lesson}/complete`),
      await me.get(`/api/learner/assessments/${assessmentId}`),
      await me.post(`/api/learner/assessments/${assessmentId}/attempt`).send({ answers: [] }),
    ]) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('COURSE_LOCKED_OVERDUE');
      expect(r.body.message).toMatch(/Ask for more time/);
    }

    const detail = await me.get(`/api/learner/courses/${course.publicId}`).expect(200);
    expect(detail.body.enrollment).toMatchObject({
      locked: true,
      extension: { limit: 2, requestsUsed: 0, requestsLeft: 2, pending: false, canRequest: true, requests: [] },
    });
    expect(detail.body.enrollment.stored_due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const list = await me.get('/api/learner/courses').expect(200);
    const card = list.body.courses.find((c: { courseId?: number; id?: number; enrollmentId: number; locked: boolean }) => c.locked);
    expect(card).toBeDefined();
    expect(card.extension.canRequest).toBe(true);

    const dash = await me.get('/api/learner/dashboard').expect(200);
    expect(dash.body.enrolled_courses.some((c: { locked: boolean }) => c.locked === true)).toBe(true);
  });

  it('does not lock without a stored date, before the date, or once complete', async () => {
    const person = await newPerson(adminA, fx.A);
    const course = await buildCourse(adminA, { lessons: 1 });
    await assign(adminA, course.id, [person.id]);
    const me = await signIn(app, person);
    // No stored date, assigned long ago: the shown fallback never locks.
    await dbQuery("UPDATE user_course_assignments SET due_date = NULL, assigned_at = now() - interval '60 days' WHERE user_id = $1 AND course_id = $2", [person.id, course.id]);
    await me.get(`/api/learner/lessons/${course.lessonIds[0]}`).expect(200);
    // Future date.
    await setDue(person.id, course.id, `'${isoIn(5)}'`);
    await me.get(`/api/learner/lessons/${course.lessonIds[0]}`).expect(200);
    await me.post(`/api/learner/courses/${course.publicId}/extension-request`).send({ reason: REASON })
      .expect(422).expect((r) => expect(r.body.code).toBe('COURSE_NOT_LOCKED'));
    // Complete it, then move the date into the past: still open.
    await me.post(`/api/learner/lessons/${course.lessonIds[0]}/complete`).expect((r) => expect(r.status).toBeLessThan(300));
    await setDue(person.id, course.id, yesterday);
    const d = await me.get(`/api/learner/courses/${course.publicId}`).expect(200);
    expect(d.body.enrollment.locked).toBe(false);
  });

  it('validates the reason and scopes the course', async () => {
    const { me, course } = await lockedCase();
    const short = await me.post(`/api/learner/courses/${course.publicId}/extension-request`).send({ reason: 'too short' }).expect(400);
    expect(short.body.errors.reason).toBeDefined();
    const long = await me.post(`/api/learner/courses/${course.publicId}/extension-request`).send({ reason: 'x'.repeat(501) }).expect(400);
    expect(long.body.errors.reason).toBeDefined();
    // Another org's course, and one not assigned to me: 404.
    const other = await buildCourse(adminB, { lessons: 1 });
    await me.post(`/api/learner/courses/${other.publicId}/extension-request`).send({ reason: REASON }).expect(404);
    const unassigned = await buildCourse(adminA, { lessons: 1 });
    await me.post(`/api/learner/courses/${unassigned.publicId}/extension-request`).send({ reason: REASON }).expect(404);
    // An admin on the learner route: 403.
    await adminA.post(`/api/learner/courses/${course.publicId}/extension-request`).send({ reason: REASON }).expect(403);
  });

  it('asks once while pending, tells only admins with assign_learning, then approve unlocks', async () => {
    const { person, me, course } = await lockedCase();
    const [one, two] = await Promise.all([
      me.post(`/api/learner/courses/${course.publicId}/extension-request`).send({ reason: REASON }),
      me.post(`/api/learner/courses/${course.publicId}/extension-request`).send({ reason: REASON }),
    ]);
    expect([one.status, two.status].sort()).toEqual([201, 409]);
    const created = one.status === 201 ? one : two;
    expect(created.body.extension).toMatchObject({ pending: true, requestsUsed: 1, canRequest: false });
    const again = await me.post(`/api/learner/courses/${course.publicId}/extension-request`).send({ reason: REASON }).expect(409);
    expect(again.body.code).toBe('EXTENSION_ALREADY_PENDING');

    const bell = (uid: number) => dbQuery("SELECT id FROM notifications WHERE user_id = $1 AND type = 'due_extension_requested' AND subject_id = $2", [uid, course.id]);
    await waitFor(() => bell(assigner.person.id), (r) => r.length === 1);
    expect(await bell(noAssign.person.id)).toHaveLength(0);
    expect(await dbQuery("SELECT 1 FROM activity_log WHERE type = 'due_date_extension_requested' AND subject_id = $1", [course.id])).toHaveLength(1);

    // Admin list: assign_learning sees it, others 403, other org does not see it.
    const list = await assigner.agent.get('/api/admin/extension-requests').query({ status: 'pending' }).expect(200);
    const row = list.body.requests.find((r: { course: { id: number } }) => r.course.id === course.id);
    expect(row).toMatchObject({ status: 'pending', reason: REASON, requests_used: 1, requests_limit: 2, learner: { id: person.id } });
    expect(list.body.counts.pending).toBeGreaterThanOrEqual(1);
    await noAssign.agent.get('/api/admin/extension-requests').expect(403);
    await me.get('/api/admin/extension-requests').expect(403);
    const b = await adminB.get('/api/admin/extension-requests').expect(200);
    expect(b.body.requests.some((r: { id: number }) => r.id === row.id)).toBe(false);
    await adminB.patch(`/api/admin/extension-requests/${row.id}`).send({ approve: false }).expect(404);

    // Approve: date required, must be after today, must be a real date.
    await assigner.agent.patch(`/api/admin/extension-requests/${row.id}`).send({ approve: true }).expect(422);
    const today = await assigner.agent.patch(`/api/admin/extension-requests/${row.id}`).send({ approve: true, due_date: isoIn(0) }).expect(422);
    expect(today.body.code).toBe('DUE_DATE_NOT_IN_FUTURE');
    await assigner.agent.patch(`/api/admin/extension-requests/${row.id}`).send({ approve: true, due_date: '2026-13-01' }).expect(400);

    const newDate = isoIn(7);
    const ok = await assigner.agent.patch(`/api/admin/extension-requests/${row.id}`).send({ approve: true, due_date: newDate }).expect(200);
    expect(ok.body.request).toMatchObject({ status: 'approved', new_due_date: newDate, current_due_date: newDate });
    const [uca] = await dbQuery('SELECT due_date FROM user_course_assignments WHERE user_id = $1 AND course_id = $2', [person.id, course.id]);
    expect(String(uca.due_date).slice(0, 10)).toBe(newDate);
    await waitFor(() => dbQuery("SELECT link FROM notifications WHERE user_id = $1 AND type = 'due_extension_approved'", [person.id]), (r) => r.length === 1);
    const again2 = await assigner.agent.patch(`/api/admin/extension-requests/${row.id}`).send({ approve: false }).expect(409);
    expect(again2.body.code).toBe('EXTENSION_ALREADY_DECIDED');

    // Unlocked.
    await me.get(`/api/learner/lessons/${course.lessonIds[0]}`).expect(200);
    await me.post(`/api/learner/lessons/${course.lessonIds[0]}/complete`).expect((r) => expect(r.status).toBeLessThan(300));
  });

  it('decline, ask again, decline: the third ask is refused (limit 2)', async () => {
    const { person, me, course } = await lockedCase();
    const ask = () => me.post(`/api/learner/courses/${course.publicId}/extension-request`).send({ reason: REASON });
    const pendingId = async () =>
      (await dbQuery("SELECT id FROM due_date_extension_requests WHERE user_id = $1 AND status = 'pending'", [person.id]))[0].id;

    await ask().expect(201);
    await adminA.patch(`/api/admin/extension-requests/${await pendingId()}`).send({ approve: false, note: '  ' }).expect(200)
      .expect((r) => expect(r.body.request).toMatchObject({ status: 'declined', decision_note: null }));
    await waitFor(() => dbQuery("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'due_extension_declined'", [person.id]), (r) => r.length === 1);
    await ask().expect(201);
    await adminA.patch(`/api/admin/extension-requests/${await pendingId()}`).send({ approve: false, note: 'Finish it this week please' }).expect(200);
    const third = await ask().expect(422);
    expect(third.body.code).toBe('EXTENSION_LIMIT_REACHED');
    const d = await me.get(`/api/learner/courses/${course.publicId}`).expect(200);
    expect(d.body.enrollment.extension).toMatchObject({ requestsUsed: 2, requestsLeft: 0, canRequest: false, latestStatus: 'declined' });
    expect(d.body.enrollment.extension.requests).toHaveLength(2);
  });

  it('re-arms the overdue notice for a new due date, once per date', async () => {
    const { person, course } = await lockedCase();
    const reminders = new RemindersService(new RemindersRepository(app.get(DatabaseService)), app.get(NotificationsService));
    const count = async () => (await dbQuery("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'course_overdue' AND subject_id = $2", [person.id, course.id])).length;
    await reminders.sendOverdue();
    expect(await count()).toBe(1);
    await reminders.sendOverdue();
    expect(await count()).toBe(1);
    // Pretend the first notice was sent for an earlier date: a new overdue date sends again.
    await dbQuery("UPDATE notifications SET created_at = now() - interval '10 days' WHERE user_id = $1 AND type = 'course_overdue'", [person.id]);
    await reminders.sendOverdue();
    expect(await count()).toBe(2);
    await reminders.sendOverdue();
    expect(await count()).toBe(2);
  });
});
