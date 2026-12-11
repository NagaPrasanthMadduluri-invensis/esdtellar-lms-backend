/**
 * Course availability (0112, specs/course-availability.md): an enrolment
 * window, a seat limit and an approval step, enforced on every path that
 * creates an enrolment (self-enrol, single and bulk assign, request approval,
 * learning-path assign), with 409 `{ message, code }` refusals and the learner
 * catalogue showing the state.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { localDay } from '@/tz';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, TEST_DUE, uniq, type Agent, type Person } from './helpers';
import { limitedAdmin } from './support/2';
import { completeCourse, makeCourse, notificationsOf, settle } from './support/3';

/** An India calendar day `n` days from today. */
const day = (n: number) => localDay(new Date(Date.now() + n * 86_400_000));

describe('course availability', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  const made: number[] = [];

  const person = async (): Promise<Person> => {
    const p = await newPerson(adminA, fx.A);
    made.push(p.id);
    return p;
  };
  const setAvail = (courseId: number, body: Record<string, unknown>) =>
    adminA.put(`/api/admin/courses/${courseId}`).send(body);
  const assignmentsOf = (courseId: number) =>
    dbQuery<{ user_id: number; assigned_by: number }>(
      'SELECT user_id, assigned_by FROM user_course_assignments WHERE course_id = $1 ORDER BY user_id',
      [courseId],
    );
  const card = async (me: Agent, courseId: number) =>
    (await me.get('/api/learner/catalogue').expect(200)).body.courses.find(
      (c: { id: number }) => Number(c.id) === courseId,
    );

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
  });
  afterAll(async () => {
    if (made.length) await dbQuery('UPDATE users SET is_active = 0 WHERE id = ANY($1)', [made]);
    await app.close();
  });

  describe('the four course fields', () => {
    it('round-trip through create, read and update; omitted keeps, null clears; bad values are refused', async () => {
      const name = uniq('Avail');
      const created = await adminA
        .post('/api/admin/courses')
        .send({
          name,
          category: 'Technical',
          available_from: day(-1),
          available_until: day(30),
          enrolment_requires_approval: true,
          seat_limit: 25,
        })
        .expect(201);
      expect(created.body.course).toEqual(
        expect.objectContaining({
          available_from: day(-1),
          available_until: day(30),
          enrolment_requires_approval: true,
          seat_limit: 25,
        }),
      );
      const id = Number(created.body.course.id);

      const read = (await adminA.get(`/api/admin/courses/${created.body.course.public_id}`).expect(200)).body.course;
      expect(read).toEqual(
        expect.objectContaining({
          seat_limit: 25,
          availability: 'open',
          seats_taken: 0,
          seats_left: 25,
          pending_requests_count: 0,
        }),
      );

      // A rename (the settings form sends none of them) keeps all four.
      const renamed = (await setAvail(id, { name: `${name} v2` }).expect(200)).body.course;
      expect(renamed).toEqual(
        expect.objectContaining({ available_from: day(-1), seat_limit: 25, enrolment_requires_approval: true }),
      );
      // null clears.
      const cleared = (
        await setAvail(id, { name, available_from: null, available_until: null, seat_limit: null, enrolment_requires_approval: false }).expect(200)
      ).body.course;
      expect(cleared).toEqual(
        expect.objectContaining({ available_from: null, available_until: null, seat_limit: null, enrolment_requires_approval: false }),
      );

      // The library list carries them too.
      const list = (await adminA.get('/api/admin/courses').expect(200)).body.courses;
      expect(list.find((c: { id: number }) => Number(c.id) === id)).toEqual(
        expect.objectContaining({ enrolment_requires_approval: false, seat_limit: null, pending_requests_count: 0 }),
      );

      const inverted = await setAvail(id, { name, available_from: day(5), available_until: day(1) });
      expect(inverted.status).toBe(422);
      expect(inverted.body.message).toMatch(/available_until/);
      expect((await setAvail(id, { name, seat_limit: 0 })).status).toBe(400);
      expect((await setAvail(id, { name, available_from: '11/12/2026' })).status).toBe(400);
    });
  });

  describe('the enrolment window', () => {
    it('hides the course from the catalogue and refuses every enrolment path outside it', async () => {
      const course = await makeCourse(adminA, { selfEnrol: true });
      const p = await person();
      const me = await signIn(app, p);
      expect(await card(me, course.id)).toBeDefined();

      for (const [window, code] of [
        [{ available_from: day(3) }, 'not_open_yet'],
        [{ available_from: null, available_until: day(-1) }, 'closed'],
      ] as const) {
        await setAvail(course.id, { name: course.name, ...window }).expect(200);
        expect(await card(me, course.id)).toBeUndefined();

        const self = await me.post(`/api/learner/catalogue/courses/${course.id}/enrol`);
        expect(self.status).toBe(409);
        expect(self.body).toEqual({ message: expect.any(String), code });

        const single = await adminA.post(`/api/admin/courses/${course.id}/assignments`).send({ user_id: p.id, due_date: TEST_DUE() });
        expect(single.status).toBe(409);
        expect(single.body.code).toBe(code);

        const bulk = await adminA.post(`/api/admin/courses/${course.id}/assignments/bulk`).send({ user_ids: [p.id], due_date: TEST_DUE() });
        expect(bulk.status).toBe(409);
        expect(bulk.body.code).toBe(code);
        expect(await assignmentsOf(course.id)).toHaveLength(0);
      }

      // The message says when, in words a person reads.
      await setAvail(course.id, { name: course.name, available_until: null, available_from: day(3) }).expect(200);
      const early = await me.post(`/api/learner/catalogue/courses/${course.id}/enrol`);
      expect(early.body.message).toMatch(/opens for enrolment on/);

      // Inside the window (both ends inclusive) it is listed and joinable.
      await setAvail(course.id, { name: course.name, available_from: day(0), available_until: day(0) }).expect(200);
      expect(await card(me, course.id)).toEqual(expect.objectContaining({ enrol_action: 'enrol' }));
      await me.post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200);

      // A closed window never takes the course away from somebody who has it,
      // and an admin can still move their due date.
      await setAvail(course.id, { name: course.name, available_from: null, available_until: day(-1) }).expect(200);
      await adminA.post(`/api/admin/courses/${course.id}/assignments`).send({ user_id: p.id, due_date: TEST_DUE(10) }).expect(200);
      await adminA.post(`/api/admin/courses/${course.id}/assignments/bulk`).send({ user_ids: [p.id], due_date: TEST_DUE(12) }).expect(201);
      const mine = (await me.get('/api/learner/courses').expect(200)).body.courses.map((x: { course: { id: number } }) => x.course.id);
      expect(mine).toContain(course.id);
    });
  });

  describe('the seat limit', () => {
    it('is all or nothing, counts completed learners, and shows Full in the catalogue', async () => {
      const course = await makeCourse(adminA, { selfEnrol: true });
      await setAvail(course.id, { name: course.name, seat_limit: 2 }).expect(200);
      const [a, b, c, d] = [await person(), await person(), await person(), await person()];

      // Three new learners do not fit in two seats: nothing is written.
      const over = await adminA.post(`/api/admin/courses/${course.id}/assignments/bulk`).send({ user_ids: [a.id, b.id, c.id], due_date: TEST_DUE() });
      expect(over.status).toBe(409);
      expect(over.body).toEqual({ message: expect.stringMatching(/2 seats left, not enough for 3/), code: 'full' });
      expect(await assignmentsOf(course.id)).toHaveLength(0);

      await adminA.post(`/api/admin/courses/${course.id}/assignments/bulk`).send({ user_ids: [a.id, b.id], due_date: TEST_DUE() }).expect(201);
      const third = await adminA.post(`/api/admin/courses/${course.id}/assignments`).send({ user_id: c.id, due_date: TEST_DUE() });
      expect(third.status).toBe(409);
      expect(third.body.code).toBe('full');

      // Re-assigning somebody who already holds a seat needs no new one.
      await adminA.post(`/api/admin/courses/${course.id}/assignments/bulk`).send({ user_ids: [a.id], due_date: TEST_DUE(20) }).expect(201);

      // A completed learner keeps their seat.
      const aAgent = await signIn(app, a);
      await completeCourse(aAgent, course);
      const dAgent = await signIn(app, d);
      const self = await dAgent.post(`/api/learner/catalogue/courses/${course.id}/enrol`);
      expect(self.status).toBe(409);
      expect(self.body.code).toBe('full');
      expect(await card(dAgent, course.id)).toEqual(
        expect.objectContaining({ seat_limit: 2, seats_left: 0, is_full: true, enrol_action: 'full' }),
      );
      expect(await card(aAgent, course.id)).toEqual(expect.objectContaining({ enrol_action: 'enrolled' }));
      expect((await adminA.get(`/api/admin/courses/${course.id}`).expect(200)).body.course).toEqual(
        expect.objectContaining({ seats_taken: 2, seats_left: 0 }),
      );

      // Raising the limit opens a seat again.
      await setAvail(course.id, { name: course.name, seat_limit: 3 }).expect(200);
      await dAgent.post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200);
      expect(await assignmentsOf(course.id)).toHaveLength(3);
    });

    it('lets exactly one of two racing enrolments take the last seat', async () => {
      const course = await makeCourse(adminA, { selfEnrol: true });
      await setAvail(course.id, { name: course.name, seat_limit: 1 }).expect(200);
      const [x, y] = [await person(), await person()];
      const [ax, ay] = [await signIn(app, x), await signIn(app, y)];
      const results = await Promise.all([
        ax.post(`/api/learner/catalogue/courses/${course.id}/enrol`),
        ay.post(`/api/learner/catalogue/courses/${course.id}/enrol`),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await assignmentsOf(course.id)).toHaveLength(1);
    });
  });

  describe('enrolment approval', () => {
    it('turns a catalogue enrolment into a request an approver approves', async () => {
      const course = await makeCourse(adminA, { selfEnrol: true });
      await setAvail(course.id, { name: course.name, enrolment_requires_approval: true }).expect(200);
      const p = await person();
      const me = await signIn(app, p);
      expect(await card(me, course.id)).toEqual(
        expect.objectContaining({ enrolment_requires_approval: true, enrol_action: 'request', request_status: null }),
      );

      const asked = await me.post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200);
      expect(asked.body).toEqual({
        enrolled: false,
        already: false,
        course_id: course.id,
        request: { id: expect.any(Number), status: 'pending' },
      });
      const requestId = asked.body.request.id;
      expect(await assignmentsOf(course.id)).toHaveLength(0);
      // A second press is the same request.
      const again = await me.post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200);
      expect(again.body).toEqual(expect.objectContaining({ already: true, request: { id: requestId, status: 'pending' } }));
      expect(await card(me, course.id)).toEqual(expect.objectContaining({ enrol_action: 'requested', request_status: 'pending' }));

      await settle();
      const told = await notificationsOf(fx.A.admin.id, 'course_access_requested');
      expect(told[0]).toEqual(expect.objectContaining({ link: `/admin/courses/${course.publicId}` }));
      expect(told[0].title).toContain(course.name);

      // The approver's list, by number or by uuid.
      const list = (await adminA.get(`/api/admin/courses/${course.publicId}/enrolment-requests`).expect(200)).body;
      expect(list.course).toEqual(expect.objectContaining({ id: course.id, enrolment_requires_approval: true, seats_left: null }));
      expect(list.requests).toEqual([
        expect.objectContaining({ id: requestId, status: 'pending', user: expect.objectContaining({ id: p.id, email: p.email }), decided_by: null }),
      ]);
      expect((await adminA.get(`/api/admin/courses/${course.id}`).expect(200)).body.course.pending_requests_count).toBe(1);

      const approved = await adminA
        .post(`/api/admin/courses/${course.id}/enrolment-requests/${requestId}/approve`)
        .send({ due_date: TEST_DUE() })
        .expect(200);
      expect(approved.body).toEqual({ request: { id: requestId, status: 'approved' }, enrolled: true });
      // The learner's own choice, approved: it reads as a self-enrolment.
      const [row] = await dbQuery<{ assigned_by: number; due_date: string }>(
        'SELECT assigned_by, due_date FROM user_course_assignments WHERE user_id = $1 AND course_id = $2',
        [p.id, course.id],
      );
      expect(row).toEqual({ assigned_by: p.id, due_date: TEST_DUE() });
      const [req] = await dbQuery<{ status: string; decided_by: number }>(
        'SELECT status, decided_by FROM course_enrolment_requests WHERE id = $1',
        [requestId],
      );
      expect(req).toEqual({ status: 'approved', decided_by: fx.A.admin.id });
      await settle();
      expect(await notificationsOf(p.id, 'course_access_approved')).toHaveLength(1);
      expect(await card(me, course.id)).toEqual(expect.objectContaining({ enrol_action: 'enrolled' }));

      // Deciding twice is a 409 with its own code.
      const twice = await adminA.post(`/api/admin/courses/${course.id}/enrolment-requests/${requestId}/reject`).send({});
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe('already_decided');

      const history = (await adminA.get(`/api/admin/courses/${course.id}/enrolment-requests?status=all`).expect(200)).body.requests;
      expect(history[0]).toEqual(expect.objectContaining({ status: 'approved', decided_by: expect.objectContaining({ id: fx.A.admin.id }) }));
      expect((await adminA.get(`/api/admin/courses/${course.id}/enrolment-requests?status=nope`)).status).toBe(400);
    });

    it('rejects with a reason, and the learner may ask again', async () => {
      const course = await makeCourse(adminA, { selfEnrol: true });
      await setAvail(course.id, { name: course.name, enrolment_requires_approval: true }).expect(200);
      const p = await person();
      const me = await signIn(app, p);
      const requestId = (await me.post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200)).body.request.id;

      const rejected = await adminA
        .post(`/api/admin/courses/${course.id}/enrolment-requests/${requestId}/reject`)
        .send({ reason: 'Only for the finance team this quarter' })
        .expect(200);
      expect(rejected.body).toEqual({ request: { id: requestId, status: 'rejected' } });
      expect(await assignmentsOf(course.id)).toHaveLength(0);
      await settle();
      const [n] = await notificationsOf(p.id, 'course_access_rejected');
      expect(n.body).toContain('Only for the finance team this quarter');
      expect(await card(me, course.id)).toEqual(expect.objectContaining({ enrol_action: 'request', request_status: 'rejected' }));

      const second = await me.post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200);
      expect(second.body.request.id).not.toBe(requestId);
      expect(second.body.already).toBe(false);
    });

    it('an admin assignment is the approval: not held pending, and it settles a waiting request', async () => {
      const course = await makeCourse(adminA, { selfEnrol: true });
      await setAvail(course.id, { name: course.name, enrolment_requires_approval: true }).expect(200);
      const [p, q] = [await person(), await person()];
      const requestId = (await (await signIn(app, p)).post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200)).body.request.id;

      await adminA.post(`/api/admin/courses/${course.id}/assignments`).send({ user_id: q.id, due_date: TEST_DUE() }).expect(201);
      await adminA.post(`/api/admin/courses/${course.id}/assignments/bulk`).send({ user_ids: [p.id], due_date: TEST_DUE() }).expect(201);
      expect((await assignmentsOf(course.id)).map((r) => r.user_id).sort()).toEqual([p.id, q.id].sort());
      const [req] = await dbQuery<{ status: string }>('SELECT status FROM course_enrolment_requests WHERE id = $1', [requestId]);
      expect(req.status).toBe('approved');
      expect((await adminA.get(`/api/admin/courses/${course.id}/enrolment-requests`).expect(200)).body.requests).toEqual([]);
    });

    it('approval obeys the seat limit and the window, and the request stays pending', async () => {
      const course = await makeCourse(adminA, { selfEnrol: true });
      await setAvail(course.id, { name: course.name, enrolment_requires_approval: true, seat_limit: 1 }).expect(200);
      const [p, q] = [await person(), await person()];
      const requestId = (await (await signIn(app, p)).post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200)).body.request.id;
      await adminA.post(`/api/admin/courses/${course.id}/assignments`).send({ user_id: q.id, due_date: TEST_DUE() }).expect(201);

      const full = await adminA.post(`/api/admin/courses/${course.id}/enrolment-requests/${requestId}/approve`).send({});
      expect(full.status).toBe(409);
      expect(full.body.code).toBe('full');

      await setAvail(course.id, { name: course.name, seat_limit: 5, available_until: day(-1) }).expect(200);
      const closed = await adminA.post(`/api/admin/courses/${course.id}/enrolment-requests/${requestId}/approve`).send({});
      expect(closed.status).toBe(409);
      expect(closed.body.code).toBe('closed');
      const [req] = await dbQuery<{ status: string }>('SELECT status FROM course_enrolment_requests WHERE id = $1', [requestId]);
      expect(req.status).toBe('pending');

      // A full approval-required course takes no new requests.
      await setAvail(course.id, { name: course.name, seat_limit: 1, available_until: null }).expect(200);
      const r = await (await signIn(app, await person())).post(`/api/learner/catalogue/courses/${course.id}/enrol`);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('full');
    });

    it('is guarded: assign_learning only, own org only', async () => {
      const course = await makeCourse(adminA, { selfEnrol: true });
      await setAvail(course.id, { name: course.name, enrolment_requires_approval: true }).expect(200);
      const p = await person();
      const requestId = (await (await signIn(app, p)).post(`/api/learner/catalogue/courses/${course.id}/enrol`).expect(200)).body.request.id;

      const viewer = await limitedAdmin(app, adminA, fx.A, ['view_reports']);
      made.push(viewer.person.id);
      await viewer.agent.get(`/api/admin/courses/${course.id}/enrolment-requests`).expect(403);
      await viewer.agent.post(`/api/admin/courses/${course.id}/enrolment-requests/${requestId}/approve`).send({}).expect(403);
      await (await signIn(app, fx.A.learner)).get(`/api/admin/courses/${course.id}/enrolment-requests`).expect(403);

      await adminB.get(`/api/admin/courses/${course.id}/enrolment-requests`).expect(404);
      await adminB.post(`/api/admin/courses/${course.id}/enrolment-requests/${requestId}/approve`).send({}).expect(404);
      await adminB.post(`/api/admin/courses/${course.id}/enrolment-requests/${requestId}/reject`).send({}).expect(404);
      // A request id of another course is not found on this one.
      const other = await makeCourse(adminA);
      await adminA.post(`/api/admin/courses/${other.id}/enrolment-requests/${requestId}/approve`).send({}).expect(404);
      expect(await assignmentsOf(course.id)).toHaveLength(0);
    });
  });

  describe('learning-path assign', () => {
    const makePath = async (courseIds: number[]) => {
      const j = await adminA.post('/api/admin/journeys').send({ title: uniq('Path'), badge_label: 'Avail' }).expect(201);
      const id = Number(j.body.journey.id);
      await adminA.put(`/api/admin/journeys/${id}/courses`).send({ courses: courseIds.map((course_id) => ({ course_id })) }).expect(200);
      return id;
    };

    it('refuses the whole path when a member course is closed or full, and writes nothing', async () => {
      const open = await makeCourse(adminA);
      const closing = await makeCourse(adminA);
      const pathId = await makePath([open.id, closing.id]);
      const [p, q] = [await person(), await person()];

      await setAvail(closing.id, { name: closing.name, available_until: day(-1) }).expect(200);
      const closed = await adminA.post(`/api/admin/journeys/${pathId}/assign`).send({ user_ids: [p.id], due_date: TEST_DUE() });
      expect(closed.status).toBe(409);
      expect(closed.body).toEqual({ message: expect.stringContaining(closing.name), code: 'closed' });
      expect(await dbQuery('SELECT 1 FROM journey_enrollments WHERE journey_id = $1', [pathId])).toHaveLength(0);
      expect(await assignmentsOf(open.id)).toHaveLength(0);

      await setAvail(closing.id, { name: closing.name, available_until: null, seat_limit: 1 }).expect(200);
      const full = await adminA.post(`/api/admin/journeys/${pathId}/assign`).send({ user_ids: [p.id, q.id], due_date: TEST_DUE() });
      expect(full.status).toBe(409);
      expect(full.body.code).toBe('full');
      expect(await dbQuery('SELECT 1 FROM journey_enrollments WHERE journey_id = $1', [pathId])).toHaveLength(0);

      // One learner fits; a learner who already holds the course needs no seat.
      await adminA.post(`/api/admin/courses/${closing.id}/assignments`).send({ user_id: q.id, due_date: TEST_DUE() }).expect(201);
      await setAvail(closing.id, { name: closing.name, seat_limit: 2 }).expect(200);
      const ok = await adminA.post(`/api/admin/journeys/${pathId}/assign`).send({ user_ids: [p.id, q.id], due_date: TEST_DUE() });
      expect(ok.status).toBeLessThan(300);
      expect(ok.body.assigned).toBe(2);
      expect((await assignmentsOf(closing.id)).map((r) => r.user_id).sort()).toEqual([p.id, q.id].sort());
      expect(await assignmentsOf(open.id)).toHaveLength(2);
    });
  });
});
