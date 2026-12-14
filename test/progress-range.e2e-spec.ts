/**
 * My progress by date range, and sharing it with a manager (run
 * 2026-12-09-progress-range-share, migration 0100).
 *
 *   GET    /api/learner/progress/range?from=&to=[&view=manager]
 *   GET    /api/learner/progress/shares/current
 *   POST   /api/learner/progress/shares            { from, to }
 *   DELETE /api/learner/progress/shares/:id
 *   GET    /api/learner/progress/shares/:id/view   (current manager, or an admin with view_employees)
 *
 * Every day is an India day and both ends of a range are inclusive. History
 * is seeded with explicit timestamps relative to the server's "today", so
 * the expectations hold on any run date. The India-midnight pair
 * (18:29:59Z is 23:59:59 India, 18:30:00Z is 00:00:00 the next India day)
 * is placed on both edges of the range: the day before `from` and the day
 * after `to` must never come back.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, lastOutbox, newPerson, signIn, uniq, type Agent, type Person } from './helpers';
import { assign, buildCourse, eventually, limitedAdmin, type BuiltCourse } from './support/2';

/** `day` moved by `n` days, on UTC midnights so no zone can move it. */
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/** The same day a year earlier (29 Feb becomes 28 Feb). */
const yearBefore = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  const last = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  return new Date(Date.UTC(y - 1, m - 1, Math.min(d, last))).toISOString().slice(0, 10);
};
/** 23:59:59 India time on `day`. */
const lastSecond = (day: string) => `${day}T18:29:59Z`;
/** 00:00:00 India time on the day after `day`. */
const nextMidnight = (day: string) => `${day}T18:30:00Z`;
/** 10:00 India time on `day`. */
const morning = (day: string) => `${day}T04:30:00Z`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('My progress by date range, and sharing it with a manager', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let learnerA: Agent;
  let today: string;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    learnerA = await signIn(app, fx.A.learner);
    const res = await learnerA.get('/api/learner/progress/range').expect(200);
    today = res.body.range.today;
  });
  afterAll(async () => {
    await app.close();
  });

  /* ───────────────────────── Range rules ───────────────────────── */
  describe('range rules', () => {
    const get = (q: string) => learnerA.get(`/api/learner/progress/range${q}`);

    it('no range given is the last 30 days, today included', async () => {
      const res = await get('').expect(200);
      expect(res.body.range).toEqual({ from: addDays(today, -29), to: today, days: 30, today });
      expect(res.body.hours.buckets.unit).toBe('day');
      expect(res.body.hours.buckets.items).toHaveLength(30);
      expect(res.body.hours.buckets.items[0].start).toBe(addDays(today, -29));
      expect(res.body.hours.buckets.items[29].end).toBe(today);
      for (const key of ['range', 'learner', 'tiles', 'courses', 'skills', 'paths', 'sessions', 'hours', 'goals', 'streak', 'notAvailable']) {
        expect(res.body).toHaveProperty(key);
      }
      expect(res.body.learner.id).toBe(fx.A.learner.id);
    });

    it('today alone, and from = to on a past day, are one-day ranges', async () => {
      const t = await get(`?from=${today}&to=${today}`).expect(200);
      expect(t.body.range).toMatchObject({ from: today, to: today, days: 1 });
      expect(t.body.hours.buckets.items).toHaveLength(1);
      const past = addDays(today, -3);
      const p = await get(`?from=${past}&to=${past}`).expect(200);
      expect(p.body.range).toMatchObject({ from: past, to: past, days: 1 });
    });

    it('exactly 30 and exactly 60 days are accepted; 60 days is charted by week', async () => {
      const thirty = await get(`?from=${addDays(today, -29)}&to=${today}`).expect(200);
      expect(thirty.body.range.days).toBe(30);
      const sixty = await get(`?from=${addDays(today, -59)}&to=${today}`).expect(200);
      expect(sixty.body.range.days).toBe(60);
      expect(sixty.body.hours.buckets.unit).toBe('week');
      expect(sixty.body.hours.buckets.items).toHaveLength(9);
      expect(sixty.body.hours.previous).toEqual(expect.objectContaining({ from: addDays(today, -119), to: addDays(today, -60) }));
    });

    it('the 12-month limit: the day after the same day a year before is allowed, that day is refused', async () => {
      const okFrom = addDays(yearBefore(today), 1);
      const ok = await get(`?from=${okFrom}&to=${today}`).expect(200);
      expect(ok.body.range.from).toBe(okFrom);
      expect(ok.body.hours.buckets.unit).toBe('month');
      const res = await get(`?from=${yearBefore(today)}&to=${today}`).expect(422);
      expect(res.body.code).toBe('RANGE_TOO_LONG');
      expect(res.body.errors.from).toEqual([expect.any(String)]);
      expect(res.body.errors.to).toBeUndefined();
    });

    it('a range ending after today is RANGE_FUTURE on `to`, never silently cut', async () => {
      const res = await get(`?from=${addDays(today, -5)}&to=${addDays(today, 1)}`).expect(422);
      expect(res.body.code).toBe('RANGE_FUTURE');
      expect(res.body.errors.to).toEqual([expect.any(String)]);
    });

    it('a bad date, only one of from/to, or from after to is RANGE_INVALID with an errors key', async () => {
      const cases: Array<[string, 'from' | 'to']> = [
        ['?from=2026-02-30&to=' + today, 'from'],
        [`?from=${addDays(today, -3)}&to=not-a-day`, 'to'],
        [`?from=${addDays(today, -3)}`, 'to'],
        [`?to=${today}`, 'from'],
        [`?from=${today}&to=${addDays(today, -1)}`, 'to'],
      ];
      for (const [q, key] of cases) {
        const res = await get(q);
        expect({ q, status: res.status }).toEqual({ q, status: 422 });
        expect(res.body.code).toBe('RANGE_INVALID');
        expect(res.body.errors[key]).toEqual([expect.any(String)]);
        expect(typeof res.body.message).toBe('string');
      }
    });

    it('the learner sees department peers; view=manager gives peers null', async () => {
      const self = await get('').expect(200);
      expect(Array.isArray(self.body.hours.dept.peers)).toBe(true);
      expect(self.body.hours.dept.peers.some((p: { isMe: boolean }) => p.isMe)).toBe(true);
      const mgr = await get('?view=manager').expect(200);
      expect(mgr.body.hours.dept.peers).toBeNull();
      expect(mgr.body.hours.dept.rank).toBe(self.body.hours.dept.rank);
    });

    it('only the learner portal may call it: an admin gets 403', async () => {
      await adminA.get('/api/learner/progress/range').expect(403);
    });
  });

  /* ─────────────────── Definitions against seeded history ─────────────────── */
  describe('definitions against seeded history', () => {
    let h: Person;
    let me: Agent;
    let from: string;
    let to: string;
    let body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const c: Record<string, BuiltCourse> = {};
    const skill: Record<string, string> = {};
    const session: Record<string, string> = {};

    const D = (n: number) => addDays(today, n);
    const row = (key: string) => body.courses.find((r: { course: { id: number } }) => Number(r.course.id) === c[key].id);
    const complete = (person: Person, lessonId: number, at: string) =>
      dbQuery('INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1, $2, $3, $4)', [person.id, lessonId, at, fx.A.id]);
    const setAssignment = (key: string, assignedDay: string, due: string | null) =>
      dbQuery('UPDATE user_course_assignments SET assigned_at = $3, due_date = $4 WHERE user_id = $1 AND course_id = $2', [h.id, c[key].id, morning(assignedDay), due]);

    beforeAll(async () => {
      from = D(-40);
      to = D(-11);
      h = await newPerson(adminA, fx.A);

      const make = async (key: string, lessons: number) => {
        c[key] = await buildCourse(adminA, { lessons, name: uniq(`Range ${key}`) });
        await assign(adminA, c[key].id, [h.id]);
      };
      await make('edge', 4);
      await make('done', 1);
      await make('oldDone', 1);
      await make('extended', 1);
      await make('late', 1);
      await make('dueLast', 1);
      await make('failed', 1);
      await make('future', 1);

      // edge: the India-midnight pair on both ends of the range.
      await setAssignment('edge', D(-60), D(30));
      await complete(h, c.edge.lessonIds[0], lastSecond(addDays(from, -1))); // day before from: out
      await complete(h, c.edge.lessonIds[1], nextMidnight(addDays(from, -1))); // from, 00:00: in
      await complete(h, c.edge.lessonIds[2], lastSecond(to)); // to, 23:59:59: in
      await complete(h, c.edge.lessonIds[3], nextMidnight(to)); // day after to: out (course completes then)

      // done: completed inside the range, before its due date.
      await setAssignment('done', D(-50), D(-15));
      await complete(h, c.done.lessonIds[0], morning(D(-20)));

      // oldDone: completed before the range, so not active and not listed.
      await setAssignment('oldDone', D(-90), D(-60));
      await complete(h, c.oldDone.lessonIds[0], morning(D(-45)));

      // extended: overdue only through its history (due D-35, replaced on D-30 by D+20).
      await setAssignment('extended', D(-60), D(20));
      const [uca] = await dbQuery<{ id: number }>('SELECT id FROM user_course_assignments WHERE user_id = $1 AND course_id = $2', [h.id, c.extended.id]);
      await dbQuery(
        `INSERT INTO due_date_extension_requests
           (organization_id, assignment_id, user_id, course_id, reason, status, due_date_at_request, new_due_date, decided_by, decided_at)
         VALUES ($1, $2, $3, $4, 'Medical leave', 'approved', $5, $6, $7, $8)`,
        [fx.A.id, uca.id, h.id, c.extended.id, D(-35), D(20), fx.A.admin.id, morning(D(-30))],
      );

      // late: current due date inside the range, never done.
      await setAssignment('late', D(-60), D(-25));
      // dueLast: due on the last day of the range; overdue starts the day after, so it is "due".
      await setAssignment('dueLast', D(-60), to);

      // failed: a failed attempt in the range; better attempts only outside it.
      await setAssignment('failed', D(-60), D(30));
      const a = await adminA.post(`/api/admin/courses/${c.failed.id}/assessments`).send({ title: 'Range quiz' }).expect(201);
      const assessmentId = Number(a.body.assessment?.id ?? a.body.id);
      await dbQuery('UPDATE assessments SET is_active = 1, passing_score = 60 WHERE id = $1', [assessmentId]);
      const attempt = (pct: number, passed: 0 | 1, at: string) =>
        dbQuery(
          'INSERT INTO user_assessment_attempts (user_id, assessment_id, score, total_questions, percentage, is_passed, submitted_at, organization_id) VALUES ($1, $2, $3, 10, $3, $4, $5, $6)',
          [h.id, assessmentId, pct, passed, at, fx.A.id],
        );
      await attempt(99, 0, lastSecond(addDays(from, -1))); // day before from
      await attempt(40, 0, morning(D(-25))); // in the range
      await attempt(95, 1, nextMidnight(to)); // day after to: a pass, but after the range

      // future: assigned after the range, no activity in it.
      await setAssignment('future', D(-5), D(30));

      // Certificates: two in (the midnight pair's inner halves), two out.
      // One certificate per course (unique), so each probe sits on its own course.
      const certs: Array<[string, string]> = [
        ['oldDone', lastSecond(addDays(from, -1))],
        ['done', nextMidnight(addDays(from, -1))],
        ['edge', lastSecond(to)],
        ['failed', nextMidnight(to)],
      ];
      for (const [key, at] of certs) {
        await dbQuery(
          'INSERT INTO certificates (user_id, course_id, certificate_code, issued_at, organization_id) VALUES ($1, $2, $3, $4, $5)',
          [h.id, c[key].id, uniq('CERT').toUpperCase(), at, fx.A.id],
        );
      }

      // Skills: earned on from (00:00), mid-range, and just outside both ends.
      const earned: Array<[string, string]> = [
        ['before', lastSecond(addDays(from, -1))],
        ['onFrom', nextMidnight(addDays(from, -1))],
        ['mid', morning(D(-20))],
        ['after', nextMidnight(to)],
      ];
      for (const [key, at] of earned) {
        skill[key] = uniq(`Skill ${key}`);
        const [s] = await dbQuery<{ id: number }>(
          'INSERT INTO skills (organization_id, name, slug) VALUES ($1, $2, $3) RETURNING id',
          [fx.A.id, skill[key], skill[key].toLowerCase()],
        );
        await dbQuery(
          'INSERT INTO user_skills (organization_id, user_id, skill_id, source_course_id, earned_at) VALUES ($1, $2, $3, $4, $5)',
          [fx.A.id, h.id, s.id, c.done.id, at],
        );
      }

      // Sessions on the day before from, from, to, and the day after to.
      const days: Array<[string, string, string | null]> = [
        ['before', addDays(from, -1), 'present'],
        ['onFrom', from, 'present'],
        ['onTo', to, null],
        ['after', addDays(to, 1), 'present'],
      ];
      for (const [key, date, mark] of days) {
        session[key] = uniq(`Range session ${key}`);
        const [s] = await dbQuery<{ id: number }>(
          `INSERT INTO sessions (title, session_type, trainer, venue_url, date, start_time, end_time, status, organization_id)
           VALUES ($1, 'Virtual', 'Range Trainer', 'https://example.test/s', $2, '10:00', '11:00', 'completed', $3) RETURNING id`,
          [session[key], date, fx.A.id],
        );
        await dbQuery('INSERT INTO session_roster (session_id, user_id, organization_id) VALUES ($1, $2, $3)', [s.id, h.id, fx.A.id]);
        if (mark) {
          await dbQuery('INSERT INTO session_attendance (session_id, user_id, status, organization_id) VALUES ($1, $2, $3, $4)', [s.id, h.id, mark, fx.A.id]);
        }
      }

      me = await signIn(app, h);
      body = (await me.get(`/api/learner/progress/range?from=${from}&to=${to}`).expect(200)).body;
    });

    it('answers for the range asked, with the previous window of the same length', () => {
      expect(body.range).toEqual({ from, to, days: 30, today });
      expect(body.hours.previous.from).toBe(addDays(from, -30));
      expect(body.hours.previous.to).toBe(addDays(from, -1));
    });

    it('India midnight: 18:29:59Z and 18:30:00Z land on adjacent India days', () => {
      const items = body.hours.buckets.items;
      expect(body.hours.buckets.unit).toBe('day');
      expect(items).toHaveLength(30);
      expect(items[0]).toMatchObject({ start: from, minutes: 10 }); // 00:00:00 on from
      expect(items[29]).toMatchObject({ start: to, minutes: 10 }); // 23:59:59 on to
      expect(row('edge').range.minutesInRange).toBe(20);
      // The 23:59:59 the day before `from` belongs to the previous window.
      // previous: edge lesson 1 (from - 1) + oldDone (D-45) = 20.
      expect(body.hours.previous.minutes).toBe(20);
    });

    it('nothing dated the day before `from` or the day after `to` comes back', () => {
      // Minutes: edge (2 lessons) + done (1 lesson), not the two outside.
      expect(body.tiles.learningMinutes).toBe(30);
      expect(body.hours.minutes).toBe(30);
      expect(body.hours.byKind).toEqual({ lessons: 30, scorm: 0, sessions: 0, external: 0 });
      expect(body.hours.buckets.items.reduce((s: number, b: { minutes: number }) => s + b.minutes, 0)).toBe(30);
      // All time still counts everything: 4 + 1 + 1 lessons of 10 minutes.
      expect(body.hours.allTimeMinutes).toBe(60);
      // Certificates: only the two inner halves of the midnight pairs.
      expect(body.tiles.certificates).toBe(2);
      // Attempts: 99 (before) and 95 (after) are not the range's scores.
      expect(body.tiles.bestScore).toBe(40);
      expect(body.tiles.avgScore).toBe(40);
      // Skills: on-from and mid only.
      expect(body.skills.gained.map((g: { name: string }) => g.name)).toEqual([skill.onFrom, skill.mid]);
      expect(body.skills.gaps).toBeNull();
      // Sessions: from and to only.
      const names = body.sessions.map((s: { name: string }) => s.name);
      expect(names).toEqual([session.onFrom, session.onTo]);
      expect(body.sessions[0]).toMatchObject({ date: from, type: 'virtual', status: 'attended', trainer: 'Range Trainer' });
      expect(body.sessions[1]).toMatchObject({ date: to, status: 'missed' });
      // Courses: one completed before the range and one assigned after it are not listed.
      expect(row('oldDone')).toBeUndefined();
      expect(row('future')).toBeUndefined();
      // Days learned: from, D-20, to.
      expect(body.tiles.daysLearned).toBe(3);
      expect(body.streak.longestInRange).toBe(1);
      for (const b of body.hours.buckets.items) {
        expect(b.start >= from && b.end <= to).toBe(true);
      }
    });

    it('active, completed and in progress follow the definitions', () => {
      const edge = row('edge').range;
      // Completed the day after `to`: active, worked, in progress, not completed in the range.
      expect(edge).toMatchObject({ active: true, completed: false, completedAt: null, inProgress: true, overdue: false, due: false, attention: [] });
      expect(edge.pctAtEnd).toBe(75);
      expect(row('edge').status).toBe('completed'); // the row's state now

      const done = row('done').range;
      expect(done).toMatchObject({ active: true, completed: true, inProgress: false, overdue: false, due: false, pctAtEnd: 100, minutesInRange: 10 });
      expect(String(done.completedAt).slice(0, 10)).toBe(D(-20));
    });

    it('overdue uses the extension history; the due date itself is still on time', () => {
      const extended = row('extended');
      // Current due date is after the range; only the replaced D-35 date made it overdue.
      expect(extended.dueDate).toBe(D(20));
      expect(extended.range).toMatchObject({ active: true, overdue: true, due: false, inProgress: false, attention: ['overdue'] });

      expect(row('late').range).toMatchObject({ overdue: true, attention: ['overdue'] });

      // Due on the last day of the range: overdue would start the day after.
      expect(row('dueLast').range).toMatchObject({ active: true, overdue: false, due: true, attention: ['due'] });
      expect(body.notAvailable.dueDateEdits).toEqual(expect.any(String));
      expect(body.notAvailable.lockHistory).toEqual(expect.any(String)); // to is before today
      expect(body.notAvailable.pctAtEnd).toBeUndefined(); // no SCORM course here
    });

    it('not passed: a failed attempt in the range and no pass by `to`', () => {
      const failed = row('failed').range;
      expect(failed).toMatchObject({ active: true, notPassed: true, inProgress: true, attention: ['notPassed'] });
      expect(failed.score).toEqual({ value: 40, kind: 'assessment', passMark: 60, passed: false });
    });

    it('tiles equal the sums over the course rows', () => {
      const rows = body.courses;
      const count = (k: string) => rows.filter((r: { range: Record<string, unknown> }) => r.range[k] === true).length;
      expect(body.tiles.completed).toBe(count('completed'));
      expect(body.tiles.total).toBe(count('active'));
      expect(body.tiles.inProgress).toBe(count('inProgress'));
      expect(body.tiles.overdue).toBe(count('overdue'));
      expect(body.tiles.notPassed).toBe(count('notPassed'));
      expect(body.tiles.learningMinutes).toBe(rows.reduce((s: number, r: { range: { minutesInRange: number } }) => s + r.range.minutesInRange, 0));
      // And the seeded values, so the sums are not trivially both zero.
      expect(body.tiles).toMatchObject({ completed: 1, total: 6, inProgress: 2, overdue: 2, notPassed: 1 });
      expect(rows).toHaveLength(6);
    });

    it('the manager preview hides peers and keeps every other figure', async () => {
      const mgr = (await me.get(`/api/learner/progress/range?from=${from}&to=${to}&view=manager`).expect(200)).body;
      expect(mgr.hours.dept.peers).toBeNull();
      expect(mgr.tiles).toEqual(body.tiles);
      expect(mgr.courses.length).toBe(body.courses.length);
    });
  });

  /* ───────────────────────── Shares ───────────────────────── */
  describe('shares', () => {
    let s: Person;
    let me: Agent;
    let manager: Agent;
    let learner2: Agent;
    let adminB: Agent;
    let sName: string;

    const shareRow = async (publicId: string) =>
      (await dbQuery<{ id: number; status: string; stopped_at: string | null; manager_id: number | null }>(
        'SELECT id, status, stopped_at, manager_id FROM progress_shares WHERE public_id = $1', [publicId]))[0];
    const activity = (shareId: number) =>
      dbQuery<{ type: string; detail: string; actor_user_id: number }>(
        "SELECT type, detail, actor_user_id FROM activity_log WHERE subject_type = 'progress_share' AND subject_id = $1 ORDER BY id", [shareId]);

    beforeAll(async () => {
      s = await newPerson(adminA, fx.A);
      await dbQuery('UPDATE users SET manager_id = $2 WHERE id = $1', [s.id, fx.A.manager.id]);
      sName = `${s.firstName} Temp`;
      me = await signIn(app, s);
      manager = await signIn(app, fx.A.manager);
      learner2 = await signIn(app, fx.A.learner2);
      adminB = await signIn(app, fx.B.admin);
    });

    it('current names the reporting-line manager and no share yet', async () => {
      const res = await me.get('/api/learner/progress/shares/current').expect(200);
      expect(res.body.share).toBeNull();
      expect(res.body.manager).toEqual({ id: fx.A.manager.id, name: expect.any(String), email: fx.A.manager.email });
    });

    it('no manager gives 422 NO_MANAGER; a refused range gives its range code', async () => {
      const loner = await newPerson(adminA, fx.A);
      await dbQuery('UPDATE users SET manager_id = NULL WHERE id = $1', [loner.id]);
      const la = await signIn(app, loner);
      const res = await la.post('/api/learner/progress/shares').send({ from: addDays(today, -29), to: today }).expect(422);
      expect(res.body.code).toBe('NO_MANAGER');
      expect((await la.get('/api/learner/progress/shares/current').expect(200)).body).toEqual({ manager: null, share: null });

      const future = await me.post('/api/learner/progress/shares').send({ from: today, to: addDays(today, 2) }).expect(422);
      expect(future.body.code).toBe('RANGE_FUTURE');
      expect(future.body.errors.to).toEqual([expect.any(String)]);
      expect(await dbQuery('SELECT 1 FROM progress_shares WHERE learner_id = ANY($1)', [[loner.id, s.id]])).toHaveLength(0);
    });

    describe('one share, end to end', () => {
      let share: { id: string; from: string; to: string; status: string; expiresAt: string; createdAt: string; stoppedAt: string | null; manager: { id: number; email: string } };
      let shareId: number;

      beforeAll(async () => {
        const res = await me.post('/api/learner/progress/shares').send({ from: addDays(today, -29), to: today }).expect(201);
        share = res.body.share;
        shareId = (await shareRow(share.id)).id;
      });

      it('create answers 201 with the share, active for 30 days, sent to the manager', async () => {
        expect(share.id).toMatch(UUID);
        expect(share).toMatchObject({ from: addDays(today, -29), to: today, status: 'active', stoppedAt: null });
        expect(share.manager).toEqual({ id: fx.A.manager.id, name: expect.any(String), email: fx.A.manager.email });
        const days = (Date.parse(share.expiresAt.replace(' ', 'T')) - Date.parse(share.createdAt.replace(' ', 'T'))) / 86_400_000;
        expect(Math.round(days)).toBe(30);
        const [db] = await dbQuery('SELECT learner_id, manager_id, organization_id, status FROM progress_shares WHERE id = $1', [shareId]);
        expect(db).toEqual({ learner_id: s.id, manager_id: fx.A.manager.id, organization_id: fx.A.id, status: 'active' });
      });

      it('notifies the manager in-app and by email, linking to the share', async () => {
        const notes = await eventually(
          () => dbQuery<{ user_id: number; link: string; body: string }>(
            "SELECT user_id, link, body FROM notifications WHERE type = 'progress_shared' AND subject_type = 'progress_share' AND subject_id = $1", [shareId]),
          (r) => r.length > 0,
        );
        expect(notes).toHaveLength(1);
        expect(notes[0].user_id).toBe(fx.A.manager.id);
        expect(notes[0].link).toBe(`/team-learning/shared/${share.id}`);
        expect(notes[0].body).toContain(sName);
        const mail = await eventually(() => lastOutbox(fx.A.manager.email, 'progress_shared'), (m) => Boolean(m?.link?.includes(share.id) || m?.body?.includes(share.id)));
        expect(mail).toBeTruthy();
        expect(`${mail.link ?? ''} ${mail.body}`).toContain(`/team-learning/shared/${share.id}`);
      });

      it('current returns the share', async () => {
        const res = await me.get('/api/learner/progress/shares/current').expect(200);
        expect(res.body.share).toMatchObject({ id: share.id, status: 'active' });
      });

      it('the current manager may open it: 200, the manager view with peers null', async () => {
        const res = await manager.get(`/api/learner/progress/shares/${share.id}/view`).expect(200);
        expect(res.body.share).toMatchObject({ id: share.id, status: 'active', learner: { id: s.id, name: sName } });
        expect(res.body.progress.range).toMatchObject({ from: share.from, to: share.to });
        expect(res.body.progress.learner.id).toBe(s.id);
        expect(res.body.progress.hours.dept.peers).toBeNull();
        // A second view the same day writes no second activity row (D4).
        await manager.get(`/api/learner/progress/shares/${share.id}/view`).expect(200);
      });

      it('another learner, and the learner themselves, get 403 SHARE_NOT_YOUR_REPORT without the name', async () => {
        for (const who of [learner2, me]) {
          const res = await who.get(`/api/learner/progress/shares/${share.id}/view`).expect(403);
          expect(res.body.code).toBe('SHARE_NOT_YOUR_REPORT');
          expect(JSON.stringify(res.body)).not.toContain(s.firstName);
          expect(res.body.progress).toBeUndefined();
        }
      });

      it('an admin with view_employees may open it; one without gets 403', async () => {
        const full = await adminA.get(`/api/learner/progress/shares/${share.id}/view`).expect(200);
        expect(full.body.progress.hours.dept.peers).toBeNull();
        const people = await limitedAdmin(app, adminA, fx.A, ['view_employees']);
        await people.agent.get(`/api/learner/progress/shares/${share.id}/view`).expect(200);
        const reports = await limitedAdmin(app, adminA, fx.A, ['view_reports']);
        const res = await reports.agent.get(`/api/learner/progress/shares/${share.id}/view`).expect(403);
        expect(res.body.code).toBe('SHARE_NOT_YOUR_REPORT');
      });

      it('another organization, a malformed id and an unknown id are 404 SHARE_NOT_FOUND', async () => {
        for (const [who, id] of [
          [adminB, share.id],
          [manager, 'not-a-uuid'],
          [manager, '00000000-0000-4000-8000-000000000000'],
        ] as Array<[Agent, string]>) {
          const res = await who.get(`/api/learner/progress/shares/${id}/view`).expect(404);
          expect(res.body.code).toBe('SHARE_NOT_FOUND');
        }
        await me.delete('/api/learner/progress/shares/00000000-0000-4000-8000-000000000000').expect(404);
      });

      it('a former manager gets 403; the new manager may open it though it was sent to the old one', async () => {
        const next = await newPerson(adminA, fx.A, 'manager');
        await dbQuery('UPDATE users SET manager_id = $2 WHERE id = $1', [s.id, next.id]);
        try {
          const res = await manager.get(`/api/learner/progress/shares/${share.id}/view`).expect(403);
          expect(res.body.code).toBe('SHARE_NOT_YOUR_REPORT');
          const nextAgent = await signIn(app, next);
          await nextAgent.get(`/api/learner/progress/shares/${share.id}/view`).expect(200);
        } finally {
          await dbQuery('UPDATE users SET manager_id = $2 WHERE id = $1', [s.id, fx.A.manager.id]);
        }
      });

      it('a re-share stops the old share and leaves the new one active', async () => {
        const res = await me.post('/api/learner/progress/shares').send({ from: addDays(today, -59), to: addDays(today, -1) }).expect(201);
        const fresh = res.body.share;
        expect(fresh.id).not.toBe(share.id);
        expect(fresh).toMatchObject({ status: 'active', from: addDays(today, -59), to: addDays(today, -1) });
        const old = await shareRow(share.id);
        expect(old.status).toBe('stopped');
        expect(old.stopped_at).not.toBeNull();
        expect((await shareRow(fresh.id)).status).toBe('active');
        expect(await dbQuery("SELECT 1 FROM progress_shares WHERE learner_id = $1 AND status = 'active'", [s.id])).toHaveLength(1);
        expect((await me.get('/api/learner/progress/shares/current').expect(200)).body.share.id).toBe(fresh.id);

        // The old link now answers 410 SHARE_STOPPED with the minimal share only.
        const gone = await manager.get(`/api/learner/progress/shares/${share.id}/view`).expect(410);
        expect(gone.body.code).toBe('SHARE_STOPPED');
        expect(gone.body.share).toEqual({
          learner: { name: sName },
          from: share.from,
          to: share.to,
          expiresAt: share.expiresAt,
          stoppedAt: expect.any(String),
        });
        expect(gone.body.progress).toBeUndefined();

        // A 410 is only told to someone allowed to open the share.
        expect((await learner2.get(`/api/learner/progress/shares/${share.id}/view`).expect(403)).body.code).toBe('SHARE_NOT_YOUR_REPORT');

        // Stop: another learner 403, the owner 200, then the view is 410.
        const other = await learner2.delete(`/api/learner/progress/shares/${fresh.id}`).expect(403);
        expect(other.body.share).toBeUndefined();
        expect((await shareRow(fresh.id)).status).toBe('active');
        const stopped = await me.delete(`/api/learner/progress/shares/${fresh.id}`).expect(200);
        expect(stopped.body.share).toMatchObject({ id: fresh.id, status: 'stopped', stoppedAt: expect.any(String) });
        expect((await shareRow(fresh.id)).status).toBe('stopped');
        expect((await manager.get(`/api/learner/progress/shares/${fresh.id}/view`).expect(410)).body.code).toBe('SHARE_STOPPED');
        expect((await me.get('/api/learner/progress/shares/current').expect(200)).body.share).toBeNull();

        // Activity: created, viewed (one row per viewer per day), stopped (replaced, then by hand).
        const first = await eventually(() => activity(shareId), (r) => r.length >= 4);
        const types = first.map((r) => r.type);
        expect(types.filter((t) => t === 'progress_share.created')).toHaveLength(1);
        expect(first.filter((r) => r.type === 'progress_share.viewed' && r.actor_user_id === fx.A.manager.id)).toHaveLength(1);
        expect(first.filter((r) => r.type === 'progress_share.viewed' && r.actor_user_id === fx.A.admin.id)).toHaveLength(1);
        expect(first.filter((r) => r.type === 'progress_share.stopped')).toEqual([
          expect.objectContaining({ detail: 'Replaced by a new share', actor_user_id: s.id }),
        ]);
        const freshId = (await shareRow(fresh.id)).id;
        const second = await eventually(() => activity(freshId), (r) => r.some((x) => x.type === 'progress_share.stopped'));
        expect(second.map((r) => r.type)).toEqual(['progress_share.created', 'progress_share.stopped']);
        expect(second[1]).toMatchObject({ detail: 'Stopped sharing progress', actor_user_id: s.id });
      });

      it('after its expiry the view is 410 SHARE_EXPIRED and current shows none', async () => {
        const res = await me.post('/api/learner/progress/shares').send({ from: today, to: today }).expect(201);
        const id = res.body.share.id;
        await manager.get(`/api/learner/progress/shares/${id}/view`).expect(200);
        await dbQuery("UPDATE progress_shares SET expires_at = now() - interval '1 minute' WHERE public_id = $1", [id]);
        const gone = await manager.get(`/api/learner/progress/shares/${id}/view`).expect(410);
        expect(gone.body.code).toBe('SHARE_EXPIRED');
        expect(gone.body.share).toEqual(expect.objectContaining({ learner: { name: sName }, from: today, to: today, stoppedAt: null }));
        expect(gone.body.progress).toBeUndefined();
        expect((await me.get('/api/learner/progress/shares/current').expect(200)).body.share).toBeNull();
        // Stopping an expired share changes nothing and says it is expired.
        const after = await me.delete(`/api/learner/progress/shares/${id}`).expect(200);
        expect(after.body.share.status).toBe('expired');
      });
    });
  });

  /* ─────────────── Review fixes (F1 to F4) and review gaps ─────────────── */
  describe('review fixes and gaps', () => {
    let manager: Agent;
    const SHARE_KEYS = ['expiresAt', 'from', 'learner', 'stoppedAt', 'to'];

    /** A fresh learner reporting to the fixture manager, signed in. */
    const reportee = async (department?: string) => {
      const p = await newPerson(adminA, fx.A);
      await dbQuery('UPDATE users SET manager_id = $2, department = COALESCE($3, department) WHERE id = $1', [p.id, fx.A.manager.id, department ?? null]);
      return { p, agent: await signIn(app, p) };
    };
    const share = async (agent: Agent, from: string, to: string) =>
      (await agent.post('/api/learner/progress/shares').send({ from, to }).expect(201)).body.share as { id: string; from: string; to: string };

    beforeAll(async () => {
      manager = await signIn(app, fx.A.manager);
    });

    it('F1: all-time minutes are the learner\'s own all time; the department and org comparison use the window only', async () => {
      const dept = uniq('RangeDept');
      const { p, agent } = await reportee(dept);
      const course = await buildCourse(adminA, { lessons: 6, name: uniq('Range F1') });
      await assign(adminA, course.id, [p.id]);
      const from = addDays(today, -20);
      const to = addDays(today, -10);
      const at = [
        morning(addDays(today, -100)), // long before: all time only
        lastSecond(addDays(from, -1)), // day before from: out
        nextMidnight(addDays(from, -1)), // from 00:00: in
        lastSecond(to), // to 23:59:59: in
        nextMidnight(to), // day after to: out
        morning(addDays(today, -2)), // after the window: all time only
      ];
      for (let i = 0; i < at.length; i++) {
        await dbQuery('INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1, $2, $3, $4)', [p.id, course.lessonIds[i], at[i], fx.A.id]);
      }
      const body = (await agent.get(`/api/learner/progress/range?from=${from}&to=${to}`).expect(200)).body;
      expect(body.hours.minutes).toBe(20);
      expect(body.hours.allTimeMinutes).toBe(60);
      // The only person in the department: rank 1, own window minutes, never all time.
      expect(body.hours.dept.name).toBe(dept);
      expect(body.hours.dept.peers).toEqual([expect.objectContaining({ isMe: true, minutes: 20 })]);
      expect(body.hours.org.find((o: { dept: string }) => o.dept === dept)).toMatchObject({ avgMinutes: 20, total: 1 });

      // The same all-time figure Learning Hours shows (hours, one decimal).
      const lh = (await agent.get('/api/learner/learning-hours').expect(200)).body;
      expect(lh.summary.allTime).toBe(1);
      expect(Math.round((body.hours.allTimeMinutes / 60) * 10) / 10).toBe(lh.summary.allTime);

      // The manager, through a share of the same window, sees the same figures.
      const s = await share(agent, from, to);
      const seen = (await manager.get(`/api/learner/progress/shares/${s.id}/view`).expect(200)).body.progress;
      expect(seen.hours).toMatchObject({ minutes: 20, allTimeMinutes: 60 });
      expect(seen.hours.dept.peers).toBeNull();
      expect(seen.hours.org.find((o: { dept: string }) => o.dept === dept)).toMatchObject({ avgMinutes: 20, total: 1 });
    });

    it('F2 and F4: a share that expired before the re-share stays 410 SHARE_EXPIRED; a live replaced one is SHARE_STOPPED; both bodies carry exactly five share keys', async () => {
      const { p, agent } = await reportee();
      const first = await share(agent, addDays(today, -29), today);
      await dbQuery("UPDATE progress_shares SET expires_at = now() - interval '3 days' WHERE public_id = $1", [first.id]);
      const second = await share(agent, addDays(today, -9), today);

      // The expired row is closed at its own expiry, not "stopped now".
      const [row] = await dbQuery<{ id: number; at_expiry: boolean }>(
        'SELECT id, (stopped_at = expires_at) AS at_expiry FROM progress_shares WHERE public_id = $1', [first.id]);
      expect(row.at_expiry).toBe(true);
      const expired = await manager.get(`/api/learner/progress/shares/${first.id}/view`).expect(410);
      expect(expired.body.code).toBe('SHARE_EXPIRED');
      expect(expired.body.share.stoppedAt).toBeNull();
      expect(Object.keys(expired.body.share).sort()).toEqual(SHARE_KEYS);
      expect(expired.body.share.learner).toEqual({ name: expect.any(String) });
      expect(expired.body.progress).toBeUndefined();
      // Nobody stopped it, so no "Replaced by a new share" is logged for it.
      const types = await dbQuery<{ type: string }>(
        "SELECT type FROM activity_log WHERE subject_type = 'progress_share' AND subject_id = $1 AND type = 'progress_share.stopped'", [row.id]);
      expect(types).toHaveLength(0);

      // A live share that is replaced still reads as stopped.
      await share(agent, addDays(today, -5), today);
      const stopped = await manager.get(`/api/learner/progress/shares/${second.id}/view`).expect(410);
      expect(stopped.body.code).toBe('SHARE_STOPPED');
      expect(stopped.body.share.stoppedAt).toEqual(expect.any(String));
      expect(Object.keys(stopped.body.share).sort()).toEqual(SHARE_KEYS);
      expect(Object.keys(stopped.body.share.learner)).toEqual(['name']);
      expect(JSON.stringify(stopped.body)).not.toContain(p.email);
    });

    it('F3: a deactivated learner\'s share is 404 SHARE_NOT_FOUND to the manager and an admin, with no name', async () => {
      const { p, agent } = await reportee();
      const s = await share(agent, addDays(today, -29), today);
      await manager.get(`/api/learner/progress/shares/${s.id}/view`).expect(200);
      await dbQuery('UPDATE users SET is_active = 0 WHERE id = $1', [p.id]);
      for (const who of [manager, adminA]) {
        const res = await who.get(`/api/learner/progress/shares/${s.id}/view`).expect(404);
        expect(res.body.code).toBe('SHARE_NOT_FOUND');
        expect(res.body.share).toBeUndefined();
        expect(res.body.progress).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain(p.firstName);
      }
    });

    it('the weekly goal reaches the manager\'s view (goals.weekly)', async () => {
      const { p, agent } = await reportee();
      await agent.put('/api/learner/goal').send({ minutes: 30 }).expect(200);
      const course = await buildCourse(adminA, { lessons: 3, name: uniq('Range goal') });
      await assign(adminA, course.id, [p.id]);
      // 30 minutes on one day ten days ago: one week meets the goal, this week has none.
      for (const lessonId of course.lessonIds) {
        await dbQuery('INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1, $2, $3, $4)', [p.id, lessonId, morning(addDays(today, -10)), fx.A.id]);
      }
      const from = addDays(today, -29);
      // Monday-start weeks touching the range.
      const monday = (day: string) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
      let weeks = 0;
      for (let m = monday(from); m <= today; m = addDays(m, 7)) weeks++;

      const s = await share(agent, from, today);
      const seen = (await manager.get(`/api/learner/progress/shares/${s.id}/view`).expect(200)).body.progress;
      expect(seen.goals.weekly).toEqual({ goalMinutes: 30, thisWeekMinutes: 0, weeksMet: 1, weeks });
      const own = (await agent.get(`/api/learner/progress/range?from=${from}&to=${today}`).expect(200)).body;
      expect(own.goals.weekly).toEqual(seen.goals.weekly);
    });

    it('DELETE of a share by a learner of another organization is 404 and the share stays active', async () => {
      const { agent } = await reportee();
      const s = await share(agent, addDays(today, -29), today);
      const learnerB = await signIn(app, fx.B.learner);
      const res = await learnerB.delete(`/api/learner/progress/shares/${s.id}`).expect(404);
      expect(res.body.code).toBe('SHARE_NOT_FOUND');
      expect(res.body.share).toBeUndefined();
      const [row] = await dbQuery<{ status: string }>('SELECT status FROM progress_shares WHERE public_id = $1', [s.id]);
      expect(row.status).toBe('active');
    });

    it('the share POST is rate limited: the 11th share in an hour is 429, per learner', async () => {
      const { p, agent } = await reportee();
      for (let i = 0; i < 10; i++) await share(agent, addDays(today, -i), today);
      const limited = await agent.post('/api/learner/progress/shares').send({ from: addDays(today, -10), to: today }).expect(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(limited.body.message).toMatch(/several times/);
      // Nothing written for the refused one: still ten rows, one of them active.
      const rows = await dbQuery<{ status: string }>('SELECT status FROM progress_shares WHERE learner_id = $1', [p.id]);
      expect(rows).toHaveLength(10);
      expect(rows.filter((r) => r.status === 'active')).toHaveLength(1);
      // Another learner is unaffected.
      const other = await reportee();
      await share(other.agent, today, today);
    });
  });
});
