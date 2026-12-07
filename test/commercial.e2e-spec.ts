/**
 * Commercial and platform (CONTEXT.md §14): Edstellar service requests,
 * the course catalogue and course training requests, the request conversation,
 * referrals (prospect invite, first-touch, reward tiers) and billing
 * (invoices, payments, the four ledger refusals, derived states).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, lastOutbox, signIn, uniq, type Agent } from './helpers';
import { limitedAdmin, waitFor } from './support/6';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe('commercial', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let sa: Agent;
  let learnerA: Agent;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    sa = await signIn(app, fx.platform.admin);
    learnerA = await signIn(app, fx.A.learner);
  });
  afterAll(async () => { await app.close(); });

  describe('service requests', () => {
    it('a tenant admin files, lists and reads a request; the platform responds and only it moves the status', async () => {
      const created = await adminA.post('/api/admin/services/requests')
        .send({ service: 'Training Needs Analysis (TNA)', answers: { goal: 'upskill' }, timeline: 'Q1', budget: '10k' }).expect(201);
      const req = created.body.request;
      expect(req).toEqual(expect.objectContaining({ service: 'Training Needs Analysis (TNA)', status: 'pending', contact_email: fx.A.admin.email, timeline: 'Q1' }));
      expect(req.ref_no).toMatch(/^REQ-\d{4}-\d{4}$/);

      const list = await adminA.get('/api/admin/services/requests').expect(200);
      expect(list.body.requests.map((r: { id: number }) => r.id)).toContain(req.id);
      expect(list.body.counts.pending).toBeGreaterThanOrEqual(1);
      expect(list.body.counts.total).toBe(list.body.requests.length);

      const one = await adminA.get(`/api/admin/services/requests/${req.id}`).expect(200);
      expect(one.body.request.answers).toEqual({ goal: 'upskill' });

      // Another tenant cannot see it; it is not in their list either.
      await adminB.get(`/api/admin/services/requests/${req.id}`).expect(404);
      const bList = await adminB.get('/api/admin/services/requests').expect(200);
      expect(bList.body.requests.map((r: { id: number }) => r.id)).not.toContain(req.id);

      // The tenant has no route that moves the status; the platform does.
      await adminA.patch(`/api/platform/service-requests/${req.id}`).send({ status: 'closed' }).expect(403);
      const pl = await sa.get('/api/platform/service-requests').expect(200);
      expect(pl.body.requests.map((r: { id: number }) => r.id)).toContain(req.id);
      const pOne = await sa.get(`/api/platform/service-requests/${req.id}`).expect(200);
      expect(pOne.body.request.organization_id).toBe(fx.A.id);
      await sa.patch(`/api/platform/service-requests/${req.id}`).send({ status: 'nonsense' }).expect(400);
      const resp = await sa.patch(`/api/platform/service-requests/${req.id}`).send({ status: 'in_discussion', response_note: 'Call booked' }).expect(200);
      expect(resp.body.request).toEqual(expect.objectContaining({ status: 'in_discussion', response_note: 'Call booked' }));

      const after = await adminA.get(`/api/admin/services/requests/${req.id}`).expect(200);
      expect(after.body.request.status).toBe('in_discussion');
      expect(after.body.request.response_note).toBe('Call booked');
      const note = await waitFor(async () => (await dbQuery(
        "SELECT user_id FROM notifications WHERE type = 'service_request_answered' AND subject_id = $1 AND user_id = $2", [req.id, fx.A.admin.id]))[0]);
      expect(note).toBeTruthy();
      await sa.get('/api/platform/service-requests/999999').expect(404);
    });

    it('refuses a service not in the catalogue, a learner, and an admin without request_services', async () => {
      await adminA.post('/api/admin/services/requests').send({ service: 'Pizza delivery' }).expect(400);
      await learnerA.get('/api/admin/services/requests').expect(403);
      const lim = await limitedAdmin(app, adminA, fx.A, ['view_dashboard']);
      await lim.agent.get('/api/admin/services/requests').expect(403);
      await lim.agent.post('/api/admin/services/requests').send({ service: 'Training Needs Analysis (TNA)' }).expect(403);
      await adminA.get('/api/platform/service-requests').expect(403);
    });
  });

  describe('Edstellar course catalogue', () => {
    const csv = join(__dirname, 'fixtures', 'edstellar-courses.csv');
    const script = join(__dirname, '..', 'scripts', 'import-edstellar-courses.mjs');
    const runImport = (file: string, ...flags: string[]) =>
      execFileSync('node', [script, file, ...flags], { env: { ...process.env }, cwd: join(__dirname, '..') }).toString();
    type CourseRow = { public_id: string; name: string; category: string; description: string };
    const get = (agent: Agent, q: Record<string, unknown> = {}) => agent.get('/api/admin/services/courses').query(q);

    beforeAll(async () => {
      expect(process.env.DATABASE_URL).toMatch(/_e2e$/); // the import writes platform-wide rows: e2e DB only
      const dry = runImport(csv);
      expect(dry).toContain('DRY RUN');
      expect(dry).toMatch(/rows read:\s+4/);
      const applied = runImport(csv, '--apply');
      expect(applied).toContain('APPLIED');
      await dbQuery("UPDATE edstellar_courses SET is_active = false WHERE name = 'E2E Course Hidden'");
    });

    it('the import script reports exact counts, is idempotent, and rejects bad rows without writing them', async () => {
      const again = runImport(csv, '--apply');
      expect(again).toMatch(/inserted:\s+0/);
      // The file is the source of truth: re-importing re-activates a course present in it.
      const [reactivated] = await dbQuery<{ is_active: boolean }>("SELECT is_active FROM edstellar_courses WHERE name = 'E2E Course Hidden'");
      expect(reactivated.is_active).toBe(true);
      await dbQuery("UPDATE edstellar_courses SET is_active = false WHERE name = 'E2E Course Hidden'");
      const bad = join(tmpdir(), `${uniq('courses')}.csv`);
      writeFileSync(bad, 'name,category,description\n,E2E Leadership,no name\nE2E Course Delta,,no category\nE2E Course Dupe,E2E Data,ok\nE2E Course Dupe,E2E Data,again\n');
      try {
        const out = runImport(bad);
        expect(out).toMatch(/inserted:\s+1/);
        expect(out).toMatch(/duplicates:\s+1/);
        expect(out).toMatch(/rejected:\s+2/);
        expect(out).toContain('row 2: empty name');
        expect(out).toContain('row 3: empty category');
        const rows = await dbQuery("SELECT 1 FROM edstellar_courses WHERE name = 'E2E Course Dupe'");
        expect(rows).toHaveLength(0); // dry run rolled back
      } finally {
        unlinkSync(bad);
      }
    });

    it('searches by prefix across name, category and description, active courses only', async () => {
      const alp = await get(adminA, { q: 'alp' }).expect(200);
      expect(alp.body.total).toBe(1);
      expect(alp.body.courses[0]).toEqual({
        public_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        name: 'E2E Course Alpha',
        category: 'E2E Leadership',
        description: expect.stringContaining('API e2e suite'),
      });
      const byDescription = await get(adminA, { q: 'comma' }).expect(200);
      expect(byDescription.body.courses.map((c: CourseRow) => c.name)).toEqual(['E2E Course Gamma']);
      const byCategory = await get(adminA, { q: 'analytics' }).expect(200);
      expect(byCategory.body.courses.map((c: CourseRow) => c.name)).toEqual(['E2E Course Gamma']); // Hidden is inactive
      expect((await get(adminA, { q: 'hidden' }).expect(200)).body).toEqual({ courses: [], total: 0 });
      expect((await get(adminA, { q: 'zzzqqq' }).expect(200)).body).toEqual({ courses: [], total: 0 });
    });

    it('filters by category, pages with limit and offset, and counts the whole match in total', async () => {
      const lead = await get(adminA, { category: 'E2E Leadership' }).expect(200);
      expect(lead.body.courses.map((c: CourseRow) => c.name)).toEqual(['E2E Course Alpha', 'E2E Course Beta']);
      expect(lead.body.total).toBe(2);
      const p1 = await get(adminA, { category: 'E2E Leadership', limit: 1 }).expect(200);
      expect(p1.body.courses.map((c: CourseRow) => c.name)).toEqual(['E2E Course Alpha']);
      expect(p1.body.total).toBe(2);
      const p2 = await get(adminA, { category: 'E2E Leadership', limit: 1, offset: 1 }).expect(200);
      expect(p2.body.courses.map((c: CourseRow) => c.name)).toEqual(['E2E Course Beta']);
      await get(adminA, { limit: 0 }).expect(400);
      await get(adminA, { limit: 51 }).expect(400);
      await get(adminA, { q: 'x'.repeat(101) }).expect(400);
    });

    it('survives injection characters and a query with nothing searchable', async () => {
      await get(adminA, { q: "al'p); DROP TABLE edstellar_courses;--:*&|!\\" }).expect(200);
      await get(adminA, { q: 'a:*|!(' }).expect(200);
      const plain = await get(adminA, { q: '&|!():*' }).expect(200);
      expect(plain.body.total).toBeGreaterThanOrEqual(3); // falls back to the plain list
      const [{ n }] = await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM edstellar_courses');
      expect(n).toBeGreaterThanOrEqual(4);
    });

    it('lists categories with the count of active courses', async () => {
      const r = await adminA.get('/api/admin/services/course-categories').expect(200);
      expect(r.body.categories).toEqual(expect.arrayContaining([
        { name: 'E2E Analytics', count: 1 },
        { name: 'E2E Leadership', count: 2 },
      ]));
    });

    it('is the same list for every tenant, and refuses a learner and an admin without request_services', async () => {
      const b = await get(adminB, { q: 'alp' }).expect(200);
      expect(b.body.total).toBe(1);
      await learnerA.get('/api/admin/services/courses').expect(403);
      await learnerA.get('/api/admin/services/course-categories').expect(403);
      const lim = await limitedAdmin(app, adminA, fx.A, ['view_dashboard']);
      await lim.agent.get('/api/admin/services/courses').expect(403);
      await lim.agent.get('/api/admin/services/course-categories').expect(403);
    });
  });

  describe('course training requests', () => {
    let alpha: string;
    let beta: string;
    let hidden: string;
    const nextMonth = (() => {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + 2);
      return d.toISOString().slice(0, 7);
    })();
    const valid = (over: Record<string, unknown> = {}) => ({
      course_ids: [alpha, beta], participants: 25, delivery_mode: 'virtual', preferred_start_month: nextMonth, ...over,
    });
    const file = (agent: Agent, body: Record<string, unknown>) => agent.post('/api/admin/services/course-requests').send(body);

    beforeAll(async () => {
      const rows = await dbQuery<{ public_id: string; name: string }>(
        "SELECT public_id, name FROM edstellar_courses WHERE name LIKE 'E2E Course %'");
      const id = (n: string) => rows.find((r) => r.name === n)!.public_id;
      alpha = id('E2E Course Alpha');
      beta = id('E2E Course Beta');
      hidden = id('E2E Course Hidden');
    });

    it('files one request for several courses; the courses are snapshotted and the platform is told', async () => {
      const res = await file(adminA, valid({
        participant_level: 'manager', delivery_mode: 'onsite', city: 'Pune', duration: 'custom', duration_note: '3 half days',
        contact_name: 'Pat Planner', contact_phone: '+91 98765 43210', notes: 'Prefer mornings',
      })).expect(201);
      const req = res.body.request;
      expect(req).toEqual(expect.objectContaining({
        kind: 'course_training', service: 'Course training', status: 'pending', course_count: 2, closed: false,
        contact_email: fx.A.admin.email, timeline: nextMonth, unread_count: 0,
      }));
      expect(req.ref_no).toMatch(/^REQ-\d{4}-\d{4}$/);
      expect(req.courses).toEqual([
        { public_id: alpha, name: 'E2E Course Alpha', category: 'E2E Leadership' },
        { public_id: beta, name: 'E2E Course Beta', category: 'E2E Leadership' },
      ]);
      expect(req.training).toEqual(expect.objectContaining({
        participants: 25, participant_level: 'manager', delivery_mode: 'onsite', city: 'Pune', preferred_start_month: nextMonth,
        duration: 'custom', duration_note: '3 half days', contact_name: 'Pat Planner', contact_phone: '+91 98765 43210', notes: 'Prefer mornings',
      }));

      const [row] = await dbQuery(
        'SELECT organization_id, requested_by, kind, service, jsonb_array_length(courses) AS n, training->>\'participants\' AS p FROM service_requests WHERE id = $1', [req.id]);
      expect(row).toEqual({ organization_id: fx.A.id, requested_by: fx.A.admin.id, kind: 'course_training', service: 'Course training', n: 2, p: '25' });

      // The snapshot survives a rename of the course.
      await dbQuery("UPDATE edstellar_courses SET name = 'E2E Course Alpha Renamed' WHERE public_id = $1", [alpha]);
      try {
        const one = await adminA.get(`/api/admin/services/requests/${req.id}`).expect(200);
        expect(one.body.request.courses[0].name).toBe('E2E Course Alpha');
      } finally {
        await dbQuery("UPDATE edstellar_courses SET name = 'E2E Course Alpha' WHERE public_id = $1", [alpha]);
      }

      const list = await adminA.get('/api/admin/services/requests').expect(200);
      expect(list.body.requests.find((r: { id: number }) => r.id === req.id)).toEqual(expect.objectContaining({ kind: 'course_training', course_count: 2 }));

      const note = await waitFor(async () => (await dbQuery(
        "SELECT user_id FROM notifications WHERE type = 'service_requested' AND subject_id = $1 AND user_id = $2", [req.id, fx.platform.admin.id]))[0]);
      expect(note).toBeTruthy();

      // Platform reads it with the organization, the courses and the details.
      const pOne = await sa.get(`/api/platform/service-requests/${req.id}`).expect(200);
      expect(pOne.body.request).toEqual(expect.objectContaining({
        organization_id: fx.A.id, kind: 'course_training', course_count: 2, requested_by_name: expect.any(String),
      }));
      expect(pOne.body.request.organization_name).toBeTruthy();
      expect(pOne.body.request.training.city).toBe('Pune');
      const onlyCourses = await sa.get('/api/platform/service-requests').query({ kind: 'course_training' }).expect(200);
      expect(onlyCourses.body.requests.map((r: { id: number }) => r.id)).toContain(req.id);
      for (const r of onlyCourses.body.requests) expect(r.kind).toBe('course_training');
      const onlyService = await sa.get('/api/platform/service-requests').query({ kind: 'service' }).expect(200);
      expect(onlyService.body.requests.map((r: { id: number }) => r.id)).not.toContain(req.id);

      // Another organization sees nothing of it.
      await adminB.get(`/api/admin/services/requests/${req.id}`).expect(404);
    });

    it('takes a start date and an end date instead of a month, and drops the city unless on-site', async () => {
      const res = await file(adminA, valid({ delivery_mode: 'virtual', city: 'Ignored', preferred_start_month: undefined, start_date: day(40), end_date: day(42) })).expect(201);
      expect(res.body.request.training).toEqual(expect.objectContaining({ start_date: day(40), end_date: day(42), preferred_start_month: null, city: null }));
      expect(res.body.request.timeline).toBeTruthy();
    });

    it('refuses a malformed request with 400', async () => {
      const bad: [string, Record<string, unknown>][] = [
        ['on-site with no city', valid({ delivery_mode: 'onsite' })],
        ['custom duration with no note', valid({ duration: 'custom' })],
        ['month and start date both', valid({ start_date: day(40) })],
        ['neither month nor start date', valid({ preferred_start_month: undefined })],
        ['end date without a start date', valid({ end_date: day(40) })],
        ['21 courses', valid({ course_ids: Array.from({ length: 21 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) })],
        ['the same course twice', valid({ course_ids: [alpha, alpha] })],
        ['no courses', valid({ course_ids: [] })],
        ['a course id that is not a uuid', valid({ course_ids: ['12'] })],
        ['zero participants', valid({ participants: 0 })],
        ['an unknown delivery mode', valid({ delivery_mode: 'carrier-pigeon' })],
        ['a bad phone', valid({ contact_phone: 'call me' })],
      ];
      for (const [label, body] of bad) {
        const r = await file(adminA, body);
        expect({ label, status: r.status }).toEqual({ label, status: 400 });
      }
    });

    it('refuses with 422 an unknown or inactive course, a past start, and an end before the start', async () => {
      const unknown = await file(adminA, valid({ course_ids: [alpha, '00000000-0000-4000-8000-000000000999'] })).expect(422);
      expect(JSON.stringify(unknown.body)).toContain('course_ids');
      const inactive = await file(adminA, valid({ course_ids: [hidden] })).expect(422);
      expect(JSON.stringify(inactive.body)).toContain('course_ids');
      await file(adminA, valid({ preferred_start_month: '2020-01' })).expect(422);
      await file(adminA, valid({ preferred_start_month: undefined, start_date: day(-2) })).expect(422);
      await file(adminA, valid({ preferred_start_month: undefined, start_date: day(40), end_date: day(39) })).expect(422);
    });

    it('refuses a learner and an admin without request_services; the organization is never read from the body', async () => {
      await file(learnerA, valid()).expect(403);
      const lim = await limitedAdmin(app, adminA, fx.A, ['view_dashboard']);
      await file(lim.agent, valid()).expect(403);
      const res = await file(adminA, valid({ organization_id: fx.B.id }));
      if (res.status === 201) expect(res.body.request.id).toBeDefined();
      const [row] = await dbQuery('SELECT organization_id FROM service_requests ORDER BY id DESC LIMIT 1');
      if (res.status === 201) expect(row.organization_id).toBe(fx.A.id);
      else expect(res.status).toBe(400);
    });
  });

  describe('request conversation', () => {
    const open = async (agent = adminA) =>
      (await agent.post('/api/admin/services/requests').send({ service: 'Training Needs Analysis (TNA)' }).expect(201)).body.request as { id: number; ref_no: string };
    const unreadOnOrgRow = async (id: number) =>
      (await adminA.get('/api/admin/services/requests').expect(200)).body.requests.find((r: { id: number }) => r.id === id).unread_count;
    const unreadOnPlatformRow = async (id: number) =>
      (await sa.get('/api/platform/service-requests').expect(200)).body.requests.find((r: { id: number }) => r.id === id).unread_count;

    it('both sides write, the list is oldest first with author and side, and each side has its own unread count', async () => {
      const req = await open();
      const m = `/api/admin/services/requests/${req.id}/messages`;
      const p = `/api/platform/service-requests/${req.id}/messages`;
      expect((await adminA.get(m).expect(200)).body).toEqual({ messages: [], total: 0, closed: false });

      const first = await adminA.post(m).send({ body: '  Can we talk Monday?  ' }).expect(201);
      expect(first.body.message).toEqual(expect.objectContaining({
        kind: 'message', side: 'org', body: 'Can we talk Monday?', status_from: null, status_to: null, author_name: expect.any(String),
      }));
      expect(first.body.message.author_name).toContain(fx.A.admin.firstName);
      expect(await unreadOnPlatformRow(req.id)).toBe(1);
      expect(await unreadOnOrgRow(req.id)).toBe(0); // my own message is not news to me

      const seen = await sa.get(p).expect(200);
      expect(seen.body.messages.map((x: { body: string }) => x.body)).toEqual(['Can we talk Monday?']);
      await sa.post(`/api/platform/service-requests/${req.id}/read`).expect(200).expect({ ok: true });
      expect(await unreadOnPlatformRow(req.id)).toBe(0);

      const reply = await sa.post(p).send({ body: 'Monday 10am works.' }).expect(201);
      expect(reply.body.message).toEqual(expect.objectContaining({ side: 'edstellar', kind: 'message', body: 'Monday 10am works.' }));
      expect(await unreadOnOrgRow(req.id)).toBe(1);
      expect(await unreadOnPlatformRow(req.id)).toBe(0);
      await adminA.post(`/api/admin/services/requests/${req.id}/read`).expect(200).expect({ ok: true });
      expect(await unreadOnOrgRow(req.id)).toBe(0);

      const all = await adminA.get(m).expect(200);
      expect(all.body.messages.map((x: { side: string; body: string }) => [x.side, x.body])).toEqual([
        ['org', 'Can we talk Monday?'], ['edstellar', 'Monday 10am works.'],
      ]);
      expect(all.body.total).toBe(2);
      const page = await adminA.get(m).query({ limit: 1, offset: 1 }).expect(200);
      expect(page.body.messages).toHaveLength(1);
      expect(page.body.total).toBe(2);
      const [{ n }] = await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM service_request_messages WHERE request_id = $1 AND organization_id = $2', [req.id, fx.A.id]);
      expect(n).toBe(2);
    });

    it('an Edstellar message rings the requester and queues email; an org message rings the platform admins', async () => {
      const req = await open();
      await sa.post(`/api/platform/service-requests/${req.id}/messages`).send({ body: 'Welcome aboard' }).expect(201);
      const bell = await waitFor(async () => (await dbQuery(
        "SELECT title, body, link FROM notifications WHERE type = 'service_request_message' AND subject_id = $1 AND user_id = $2", [req.id, fx.A.admin.id]))[0]);
      expect(bell).toEqual({ title: `Edstellar wrote about ${req.ref_no}`, body: 'Welcome aboard', link: `/admin/services?request=${req.id}` });
      const mail = await waitFor(() => lastOutbox(fx.A.admin.email, 'service_request_message'));
      expect(mail).toBeTruthy();

      await adminA.post(`/api/admin/services/requests/${req.id}/messages`).send({ body: 'Thanks, one question' }).expect(201);
      const platformBell = await waitFor(async () => (await dbQuery(
        "SELECT title, link FROM notifications WHERE type = 'service_request_org_message' AND subject_id = $1 AND user_id = $2", [req.id, fx.platform.admin.id]))[0]);
      expect(platformBell.link).toBe(`/platform/services?request=${req.id}`);
      expect(platformBell.title).toContain(req.ref_no);
    });

    it('a Platform status change is a timeline row, a note is a message, and an unchanged status writes no status row', async () => {
      const req = await open();
      await sa.patch(`/api/platform/service-requests/${req.id}`).send({ status: 'in_discussion', response_note: 'Call booked' }).expect(200);
      let rows = (await adminA.get(`/api/admin/services/requests/${req.id}/messages`).expect(200)).body.messages;
      expect(rows.map((x: { kind: string; side: string }) => [x.kind, x.side])).toEqual([['message', 'edstellar'], ['status', 'edstellar']]);
      expect(rows[0].body).toBe('Call booked');
      expect(rows[1]).toEqual(expect.objectContaining({ body: null, status_from: 'pending', status_to: 'in_discussion' }));
      expect(await unreadOnOrgRow(req.id)).toBe(2); // status rows count as news

      await sa.patch(`/api/platform/service-requests/${req.id}`).send({ status: 'in_discussion' }).expect(200);
      rows = (await adminA.get(`/api/admin/services/requests/${req.id}/messages`).expect(200)).body.messages;
      expect(rows).toHaveLength(2);
      const kept = await sa.get(`/api/platform/service-requests/${req.id}`).expect(200);
      expect(kept.body.request.response_note).toBe('Call booked'); // no note sent, none lost
    });

    it('Completed, Declined and legacy Closed are read-only: 409 with the sentence, both sides, the thread still readable', async () => {
      const sentence = 'This request is closed. Send a new request to continue.';
      for (const status of ['completed', 'declined', 'closed']) {
        const req = await open();
        await sa.patch(`/api/platform/service-requests/${req.id}`).send({ status }).expect(200);
        const o = await adminA.post(`/api/admin/services/requests/${req.id}/messages`).send({ body: 'one more thing' }).expect(409);
        expect(JSON.stringify(o.body)).toContain(sentence);
        await sa.post(`/api/platform/service-requests/${req.id}/messages`).send({ body: 'late' }).expect(409);
        const read = await adminA.get(`/api/admin/services/requests/${req.id}/messages`).expect(200);
        expect(read.body.closed).toBe(true);
        expect(read.body.messages.at(-1)).toEqual(expect.objectContaining({ kind: 'status', status_from: 'pending', status_to: status }));
        const detail = await adminA.get(`/api/admin/services/requests/${req.id}`).expect(200);
        expect(detail.body.request).toEqual(expect.objectContaining({ status, closed: true }));
        // Platform may reopen by changing the status.
        await sa.patch(`/api/platform/service-requests/${req.id}`).send({ status: 'in_discussion' }).expect(200);
        await adminA.post(`/api/admin/services/requests/${req.id}/messages`).send({ body: 'back again' }).expect(201);
      }
      const counts = (await sa.get('/api/platform/service-requests').expect(200)).body.counts;
      expect(counts).toEqual(expect.objectContaining({ completed: expect.any(Number), declined: expect.any(Number), closed: expect.any(Number) }));
    });

    it('refuses an empty body and a body over 2000 characters, and keeps the 2000 limit exact', async () => {
      const req = await open();
      const m = `/api/admin/services/requests/${req.id}/messages`;
      await adminA.post(m).send({ body: '   ' }).expect(400);
      await adminA.post(m).send({}).expect(400);
      await adminA.post(m).send({ body: 'x'.repeat(2001) }).expect(400);
      await sa.post(`/api/platform/service-requests/${req.id}/messages`).send({ body: 'x'.repeat(2001) }).expect(400);
      await adminA.post(m).send({ body: 'x'.repeat(2000) }).expect(201);
      // An organization id in the body is ignored: the row stays in the caller's organization.
      const forged = await adminA.post(m).send({ body: 'forged', organization_id: fx.B.id });
      if (forged.status === 201) {
        const [row] = await dbQuery('SELECT organization_id FROM service_request_messages WHERE id = $1', [forged.body.message.id]);
        expect(row.organization_id).toBe(fx.A.id);
      } else expect(forged.status).toBe(400);
      await adminA.get(m).query({ limit: 501 }).expect(400);
    });

    it('another organization gets 404 on the thread, and Platform gets 404 for an unknown request', async () => {
      const req = await open();
      const m = `/api/admin/services/requests/${req.id}/messages`;
      await adminB.get(m).expect(404);
      await adminB.post(m).send({ body: 'peeking' }).expect(404);
      await adminB.post(`/api/admin/services/requests/${req.id}/read`).expect(404);
      await adminB.get(`/api/admin/services/requests/${req.id}`).expect(404);
      const [{ n }] = await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM service_request_messages WHERE request_id = $1', [req.id]);
      expect(n).toBe(0);
      await sa.get('/api/platform/service-requests/999999/messages').expect(404);
      await sa.post('/api/platform/service-requests/999999/messages').send({ body: 'hello' }).expect(404);
      await sa.post('/api/platform/service-requests/999999/read').expect(404);
    });

    it('refuses a learner, an admin without request_services, and a tenant admin on the platform routes', async () => {
      const req = await open();
      const m = `/api/admin/services/requests/${req.id}`;
      await learnerA.get(`${m}/messages`).expect(403);
      await learnerA.post(`${m}/messages`).send({ body: 'hi' }).expect(403);
      await learnerA.post(`${m}/read`).expect(403);
      await learnerA.get(m).expect(403);
      const lim = await limitedAdmin(app, adminA, fx.A, ['view_dashboard']);
      await lim.agent.get(`${m}/messages`).expect(403);
      await lim.agent.post(`${m}/messages`).send({ body: 'hi' }).expect(403);
      await lim.agent.post(`${m}/read`).expect(403);
      const p = `/api/platform/service-requests/${req.id}`;
      await adminA.get(`${p}/messages`).expect(403);
      await adminA.post(`${p}/messages`).send({ body: 'hi' }).expect(403);
      await adminA.post(`${p}/read`).expect(403);
      await learnerA.get(`${p}/messages`).expect(403);
      const [{ n }] = await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM service_request_messages WHERE request_id = $1', [req.id]);
      expect(n).toBe(0);
    });

    it('migration 0097 is idempotent and moves a legacy response_note into a first Edstellar message', async () => {
      const [legacy] = await dbQuery<{ id: number }>(
        `INSERT INTO service_requests (organization_id, ref_no, service, status, response_note, contact_name, contact_email)
         VALUES ($1, $2, 'Training Needs Analysis (TNA)', 'in_discussion', 'Legacy reply', 'Legacy', 'legacy@e2e.test') RETURNING id`,
        [fx.A.id, uniq('LEG')]);
      const sql = readFileSync(join(__dirname, '..', 'src', 'database', 'migrations', '0097_service_conversations.sql'), 'utf8');
      await dbQuery(sql);
      await dbQuery(sql);
      const msgs = await dbQuery('SELECT side, kind, author_name, body FROM service_request_messages WHERE request_id = $1', [legacy.id]);
      expect(msgs).toEqual([{ side: 'edstellar', kind: 'message', author_name: 'Edstellar', body: 'Legacy reply' }]);
      const thread = await adminA.get(`/api/admin/services/requests/${legacy.id}/messages`).expect(200);
      expect(thread.body.messages.map((x: { body: string }) => x.body)).toEqual(['Legacy reply']);
    });
  });

  describe('referrals', () => {
    const prospect = () => `${uniq('prospect')}@prospect.e2e.test`;
    const refer = (agent: Agent, email: string) =>
      agent.post('/api/admin/referrals').send({ company_name: uniq('Co'), contact_name: 'Pat Prospect', contact_email: email });

    it('creates a referral, emails the prospect as a direct outbox row with no user, and tells the platform', async () => {
      const email = prospect();
      const r = await refer(adminA, email).expect(201);
      const ref = r.body.referral;
      expect(ref.ref_no).toMatch(/^REF-\d{4}-\d{4}$/);
      expect(ref).toEqual(expect.objectContaining({ status: 'invited', contact_email: email, referrer_email: fx.A.admin.email }));

      const row = await waitFor(async () => (await dbQuery(
        'SELECT user_id, type, to_email, organization_id, status FROM email_outbox WHERE to_email = $1', [email]))[0]);
      expect(row).toEqual(expect.objectContaining({ user_id: null, type: 'referral_invite', organization_id: fx.A.id, status: 'pending' }));

      const platformNote = await waitFor(async () => (await dbQuery(
        "SELECT user_id FROM notifications WHERE type = 'referral_received' AND subject_id = $1 AND user_id = $2", [ref.id, fx.platform.admin.id]))[0]);
      expect(platformNote).toBeTruthy();

      const one = await adminA.get(`/api/admin/referrals/${ref.id}`).expect(200);
      expect(one.body.referral.id).toBe(ref.id);
      await adminB.get(`/api/admin/referrals/${ref.id}`).expect(404);
    });

    it('a prospect email is first-touch: the same address from another org is a 409, whatever its case', async () => {
      const email = prospect();
      await refer(adminA, email).expect(201);
      await refer(adminB, email.toUpperCase()).expect(409);
      await refer(adminA, email).expect(409);
    });

    it('converting tells the referrer once, and the reward tier is 15% at 2 and 25% at 3 conversions', async () => {
      const start = await adminA.get('/api/admin/referrals').expect(200);
      expect(start.body.reward).toEqual(expect.objectContaining({ convertedCount: 0, discountPct: 0, nextTierAt: 2, nextDiscountPct: 15 }));

      const ids: number[] = [];
      for (let i = 0; i < 3; i++) ids.push((await refer(adminA, prospect()).expect(201)).body.referral.id);

      const expected = [
        { convertedCount: 1, discountPct: 0, nextTierAt: 2, toNext: 1 },
        { convertedCount: 2, discountPct: 15, nextTierAt: 3, nextDiscountPct: 25 },
        { convertedCount: 3, discountPct: 25, nextTierAt: null, toNext: 0 },
      ];
      for (const [i, id] of ids.entries()) {
        const p = await sa.patch(`/api/platform/referrals/${id}`).send({ status: 'converted', platform_note: 'Signed', converted_organization_id: fx.B.id }).expect(200);
        expect(p.body.referral).toEqual(expect.objectContaining({ status: 'converted', converted_organization_id: fx.B.id }));
        expect(p.body.referral.converted_at).toBeTruthy();
        const list = await adminA.get('/api/admin/referrals').expect(200);
        expect(list.body.reward).toEqual(expect.objectContaining(expected[i]));
        expect(list.body.counts.converted).toBe(i + 1);
      }

      const notes = await waitFor(async () => {
        const x = await dbQuery("SELECT subject_id FROM notifications WHERE type = 'referral_converted' AND user_id = $1 AND subject_id = ANY($2)", [fx.A.admin.id, ids]);
        return x.length === 3 ? x : null;
      });
      expect(notes).toHaveLength(3);

      // Re-saving a converted referral does not ring the bell again.
      await sa.patch(`/api/platform/referrals/${ids[0]}`).send({ status: 'converted' }).expect(200);
      await new Promise((r) => setTimeout(r, 300));
      const again = await dbQuery("SELECT id FROM notifications WHERE type = 'referral_converted' AND subject_id = $1", [ids[0]]);
      expect(again).toHaveLength(1);

      // Org B's reward is untouched by org A's conversions.
      const b = await adminB.get('/api/admin/referrals').expect(200);
      expect(b.body.reward.convertedCount).toBe(0);
    });

    it('the platform queue lists every org, reads one, and refuses a bad status or organization', async () => {
      const ref = (await refer(adminB, prospect()).expect(201)).body.referral;
      const all = await sa.get('/api/platform/referrals').expect(200);
      const orgs = new Set(all.body.referrals.map((r: { organization_id: number }) => r.organization_id));
      expect(orgs.has(fx.A.id) && orgs.has(fx.B.id)).toBe(true);
      const onlyB = await sa.get('/api/platform/referrals').query({ organization_id: fx.B.id }).expect(200);
      for (const r of onlyB.body.referrals) expect(r.organization_id).toBe(fx.B.id);
      const one = await sa.get(`/api/platform/referrals/${ref.id}`).expect(200);
      expect(one.body.referral.company_name).toBe(ref.company_name);
      await sa.patch(`/api/platform/referrals/${ref.id}`).send({ status: 'won' }).expect(400);
      await sa.patch(`/api/platform/referrals/${ref.id}`).send({ status: 'converted', converted_organization_id: 999999 }).expect(400);
      const contacted = await sa.patch(`/api/platform/referrals/${ref.id}`).send({ status: 'contacted' }).expect(200);
      expect(contacted.body.referral.status).toBe('contacted');
      await sa.get('/api/platform/referrals/999999').expect(404);
    });

    it('refuses a learner, an admin without manage_referrals, and a tenant admin on the platform queue', async () => {
      await learnerA.post('/api/admin/referrals').send({ company_name: 'X', contact_name: 'Y', contact_email: prospect() }).expect(403);
      const lim = await limitedAdmin(app, adminA, fx.A, ['view_dashboard']);
      await lim.agent.get('/api/admin/referrals').expect(403);
      await adminA.get('/api/platform/referrals').expect(403);
      await adminA.patch('/api/platform/referrals/1').send({ status: 'converted' }).expect(403);
      await adminA.post('/api/admin/referrals').send({ company_name: 'X', contact_name: 'Y', contact_email: 'not-an-email' }).expect(400);
    });
  });

  describe('billing', () => {
    const create = (body: Record<string, unknown>) =>
      sa.post('/api/platform/billing/invoices').send({ organization_id: fx.A.id, issue_date: day(-1), due_date: day(30), amount: 1000, ...body });

    it('creates, reads, lists and edits an invoice; payments move the derived state', async () => {
      const c = await create({ status: 'issued', description: uniq('inv') }).expect(201);
      const inv = c.body.invoice;
      expect(inv).toEqual(expect.objectContaining({ organization_id: fx.A.id, amount: 1000, paid: 0, outstanding: 1000, status: 'issued', state: 'issued' }));
      expect(inv.invoice_no).toBeTruthy();

      const list = await sa.get('/api/platform/billing/invoices').query({ organization_id: fx.A.id }).expect(200);
      expect(list.body.invoices.map((i: { id: number }) => i.id)).toContain(inv.id);
      for (const i of list.body.invoices) expect(i.organization_id).toBe(fx.A.id);
      expect(list.body.totals).toEqual(expect.objectContaining({ invoiced: expect.any(Number), collected: expect.any(Number) }));

      const paid = await sa.post(`/api/platform/billing/invoices/${inv.id}/payments`).send({ amount: 400, paid_on: day(0), method: 'bank_transfer', reference: 'TX1' }).expect(201);
      expect(paid.body.invoice).toEqual(expect.objectContaining({ paid: 400, outstanding: 600, state: 'part_paid', payment_count: 1 }));
      expect(paid.body.payments).toHaveLength(1);
      const paymentId = paid.body.payments[0].id;

      const got = await sa.get(`/api/platform/billing/invoices/${inv.id}`).expect(200);
      expect(got.body.payments[0]).toEqual(expect.objectContaining({ amount: 400, reference: 'TX1' }));

      // Raising the amount is fine; the outstanding follows.
      const up = await sa.patch(`/api/platform/billing/invoices/${inv.id}`).send({ amount: 1200, notes: 'raised' }).expect(200);
      expect(up.body.invoice).toEqual(expect.objectContaining({ amount: 1200, outstanding: 800, notes: 'raised' }));

      // Paying the rest makes it paid.
      const full = await sa.post(`/api/platform/billing/invoices/${inv.id}/payments`).send({ amount: 800, paid_on: day(0) }).expect(201);
      expect(full.body.invoice).toEqual(expect.objectContaining({ state: 'paid', outstanding: 0 }));

      // Removing a payment reopens it.
      const un = await sa.delete(`/api/platform/billing/invoices/${inv.id}/payments/${paymentId}`).expect(200);
      expect(un.body.invoice).toEqual(expect.objectContaining({ paid: 800, state: 'part_paid' }));
      await sa.delete(`/api/platform/billing/invoices/${inv.id}/payments/${paymentId}`).expect(404);
    });

    it('refuses an overpayment, lowering below paid, deleting with payments, and a due date before issue', async () => {
      const inv = (await create({ status: 'issued' }).expect(201)).body.invoice;
      await sa.post(`/api/platform/billing/invoices/${inv.id}/payments`).send({ amount: 300, paid_on: day(0) }).expect(201);

      await sa.post(`/api/platform/billing/invoices/${inv.id}/payments`).send({ amount: 701, paid_on: day(0) }).expect(422);
      await sa.patch(`/api/platform/billing/invoices/${inv.id}`).send({ amount: 299 }).expect(422);
      await sa.delete(`/api/platform/billing/invoices/${inv.id}`).expect(422);
      await sa.patch(`/api/platform/billing/invoices/${inv.id}`).send({ due_date: day(-5) }).expect(422);
      await create({ issue_date: day(0), due_date: day(-1) }).expect(422);

      // Nothing changed.
      const [row] = await dbQuery('SELECT amount::float AS amount, due_date::text AS due FROM invoices WHERE id = $1', [inv.id]);
      expect(row.amount).toBe(1000);
      expect(row.due).toBe(day(30));
      const [{ n }] = await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM invoice_payments WHERE invoice_id = $1', [inv.id]);
      expect(n).toBe(1);
    });

    it('derives draft, overdue and void; a draft or void invoice takes no payment; an unpaid one can be deleted', async () => {
      const draft = (await create({}).expect(201)).body.invoice;
      expect(draft.state).toBe('draft');
      await sa.post(`/api/platform/billing/invoices/${draft.id}/payments`).send({ amount: 10, paid_on: day(0) }).expect(422);

      const overdue = (await create({ status: 'issued', issue_date: day(-60), due_date: day(-30) }).expect(201)).body.invoice;
      expect(overdue.state).toBe('overdue');

      const voided = await sa.patch(`/api/platform/billing/invoices/${overdue.id}`).send({ status: 'void' }).expect(200);
      expect(voided.body.invoice.state).toBe('void');
      await sa.post(`/api/platform/billing/invoices/${overdue.id}/payments`).send({ amount: 10, paid_on: day(0) }).expect(422);

      const del = await sa.delete(`/api/platform/billing/invoices/${draft.id}`).expect(200);
      expect(del.body.message).toMatch(/deleted/i);
      await sa.get(`/api/platform/billing/invoices/${draft.id}`).expect(404);
      await sa.post('/api/platform/billing/invoices').send({ organization_id: fx.A.id, issue_date: day(0), due_date: day(1), amount: -5 }).expect(400);
    });

    it('is platform-only', async () => {
      await adminA.get('/api/platform/billing/invoices').expect(403);
      await adminA.post('/api/platform/billing/invoices').send({ organization_id: fx.A.id, issue_date: day(0), due_date: day(1), amount: 1 }).expect(403);
      await learnerA.get('/api/platform/billing/invoices').expect(403);
    });
  });
});
