/**
 * India time on a UTC database (BACKEND_STRUCTURE.md §6.5, 2026-12-09).
 *
 * The pool no longer sets a session time zone: the database's default (UTC)
 * applies, and every day / month / "today" in SQL names India time through
 * `src/database/india-time.ts`. These cases sit in the window that matters:
 * 00:00-05:30 India time, when the UTC date is still the previous day. `T0`
 * is the start of the current India day, so every case is deterministic at
 * any wall-clock time.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import {
  indiaDaySql,
  indiaDayStartSql,
  indiaTodaySql,
  indiaTruncSql,
  isoInstantSql,
} from '@/database/india-time';
import { createOrgScope } from '@/database/org-scope';
import { OverdueLockRepository } from '@/modules/due-date-extensions/overdue-lock.repository';
import { LearningHoursRepository } from '@/modules/learning-hours/learning-hours.repository';
import { RemindersRepository } from '@/modules/reminders/reminders.repository';
import { AnalyticsRepository } from '@/modules/reports/analytics.repository';
import { localDay } from '@/tz';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, uniq, type Agent } from './helpers';
import { makeCourse } from './support/4';

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/** `day` moved by `n` days, on UTC midnights so no zone can move it. */
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('india time on a UTC database', () => {
  let app: NestExpressApplication;
  let db: DatabaseService['db'];
  const fx = fixtures();
  let adminA: Agent;
  let platformId: number;
  const TODAY = localDay();
  const YESTERDAY = addDays(TODAY, -1);
  /** The first instant of today's India day (18:30 UTC the day before). */
  const T0 = new Date(`${TODAY}T00:00:00+05:30`);
  const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000).toISOString();

  beforeAll(async () => {
    app = await createTestApp();
    db = app.get(DatabaseService).db;
    adminA = await signIn(app, fx.A.admin);
    [{ id: platformId }] = await dbQuery<{ id: number }>('SELECT id FROM organizations WHERE is_platform = true');
  });
  /** People this spec created; their assignments are removed afterwards so
   *  org A's shared lists (Action Required is capped at 25) are left as found. */
  const created: number[] = [];
  const newLearner = async (extra: Record<string, unknown> = {}) => {
    const p = await newPerson(adminA, fx.A, 'learner', extra);
    created.push(p.id);
    return p;
  };
  afterAll(async () => {
    if (created.length) await dbQuery('DELETE FROM user_course_assignments WHERE user_id = ANY($1::int[])', [created]);
    await app.close();
  });

  const scopeA = () => createOrgScope(fx.A.id, platformId);
  const one = async <T>(q: SQL): Promise<T> => (await db.all<T>(q))[0];

  it("the app's pool runs on the database default zone (UTC)", async () => {
    const row = await one<{ TimeZone: string }>(sql`SHOW TimeZone`);
    expect(['UTC', 'Etc/UTC']).toContain(row.TimeZone);
  });

  describe('helpers against Postgres', () => {
    const probe = sql`SELECT
        ${indiaDaySql(sql`'2026-12-09T18:45:00Z'::timestamptz`)}::text AS after_midnight,
        ${indiaDaySql(sql`'2026-12-09T18:29:59Z'::timestamptz`)}::text AS before_midnight,
        ${indiaTruncSql('week', sql`'2026-12-13T19:00:00Z'::timestamptz`)}::text AS week,
        ${indiaTruncSql('month', sql`'2026-11-30T19:00:00Z'::timestamptz`)}::text AS month,
        ${indiaDayStartSql('2026-12-10')} AS day_start,
        ${isoInstantSql(sql`'2026-12-09T04:30:00.5Z'::timestamptz`)} AS iso,
        ${indiaTodaySql()}::text AS today`;

    const expected = {
      after_midnight: '2026-12-10',
      before_midnight: '2026-12-09',
      week: '2026-12-14',
      month: '2026-12-01',
      day_start: '2026-12-09T18:30:00Z',
      iso: '2026-12-09T04:30:00.500000Z',
    };

    it('give India days, weeks and months, and ISO instants', async () => {
      const row = await one<Record<string, string>>(probe);
      expect(row).toMatchObject(expected);
      expect(row.today).toBe(localDay());
    });

    it.each(['Pacific/Kiritimati', 'Etc/GMT+12'])('give the same results with the session on %s', async (zone) => {
      const row = await db.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL TimeZone = '${zone}'`));
        return (await tx.execute(probe)).rows[0] as Record<string, string>;
      });
      expect(row).toMatchObject(expected);
      expect(row.today).toBe(localDay());
    });
  });

  describe('domain cases in the 00:00-05:30 India window', () => {
    it('a lesson at 00:30 India time is learned today; at 23:59 yesterday it is yesterday', async () => {
      const person = await newLearner();
      const me = await signIn(app, person);
      const c = await makeCourse(adminA, { assign: [person.id], lessons: 1, minutes: 30 });
      await me.post(`/api/learner/lessons/${c.lessons[0].publicId}/complete`).expect((r) => {
        if (r.status >= 300) throw new Error(`complete: ${r.status}`);
      });
      const repo = app.get(LearningHoursRepository, { strict: false });

      await dbQuery('UPDATE user_lesson_completions SET completed_at = $2 WHERE user_id = $1', [person.id, at(30)]);
      let dash = (await me.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.learned_today).toBe(true);
      let days = await repo.learnerMinutesByDay(scopeA(), person.id, TODAY, TODAY);
      expect(days.map((d) => d.day)).toEqual([TODAY]);
      let range = (await me.get(`/api/learner/progress/range?from=${TODAY}&to=${TODAY}`).expect(200)).body;
      expect(range.hours.minutes).toBe(30);

      await dbQuery('UPDATE user_lesson_completions SET completed_at = $2 WHERE user_id = $1', [person.id, at(-1)]);
      dash = (await me.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.learned_today).toBe(false);
      expect(dash.streak).toBe(1);
      days = await repo.learnerMinutesByDay(scopeA(), person.id, YESTERDAY, TODAY);
      expect(days.map((d) => d.day)).toEqual([YESTERDAY]);
      range = (await me.get(`/api/learner/progress/range?from=${TODAY}&to=${TODAY}`).expect(200)).body;
      expect(range.hours.minutes).toBe(0);
    });

    it('due yesterday (India) locks and is overdue; due today does not lock and is due today', async () => {
      const person = await newLearner();
      const c = await makeCourse(adminA, { assign: [person.id], lessons: 2 });
      const lock = app.get(OverdueLockRepository, { strict: false });
      // The reminder sweep lives in the worker, not the API app: build it on the app's pool.
      const reminders = new RemindersRepository(app.get(DatabaseService));
      const setDue = (day: string) =>
        dbQuery('UPDATE user_course_assignments SET due_date = $3 WHERE user_id = $1 AND course_id = $2', [person.id, c.id, day]);
      const mine = (rows: { user_id: number; course_id: number }[]) =>
        rows.some((r) => Number(r.user_id) === person.id && Number(r.course_id) === c.id);

      await setDue(YESTERDAY);
      let state = await lock.lockState(scopeA(), person.id, c.id);
      expect(state).toMatchObject({ locked: true, today: TODAY });
      expect(mine(await reminders.overdueSinceYesterday())).toBe(true);

      // A course_overdue sent 10 minutes into the due day (still the UTC day
      // before) counts as sent for this due date.
      const sentAt = new Date(new Date(`${YESTERDAY}T00:00:00+05:30`).getTime() + 10 * 60_000).toISOString();
      await dbQuery(
        `INSERT INTO notifications (organization_id, user_id, type, title, subject_type, subject_id, created_at)
         VALUES ($1, $2, 'course_overdue', 'Overdue', 'course', $3, $4)`,
        [fx.A.id, person.id, c.id, sentAt],
      );
      expect(mine(await reminders.overdueSinceYesterday())).toBe(false);

      await setDue(TODAY);
      state = await lock.lockState(scopeA(), person.id, c.id);
      expect(state).toMatchObject({ locked: false, today: TODAY });
      expect(mine(await reminders.dueTodayNotStarted())).toBe(true);
    });

    it('a completion at 00:30 on 1 Dec India time (30 Nov UTC) is December, week 1', async () => {
      const department = uniq('TzDept');
      const person = await newLearner({ department });
      const me = await signIn(app, person);
      const c = await makeCourse(adminA, { assign: [person.id], lessons: 1, minutes: 30 });
      await me.post(`/api/learner/lessons/${c.lessons[0].publicId}/complete`).expect((r) => {
        if (r.status >= 300) throw new Error(`complete: ${r.status}`);
      });
      await dbQuery('UPDATE user_lesson_completions SET completed_at = $2 WHERE user_id = $1', [person.id, '2026-11-30T19:00:00Z']);
      const analytics = app.get(AnalyticsRepository, { strict: false });
      const dec = (await analytics.weeklyHoursByDepartment(scopeA(), '2026-12')).filter((r) => r.dept === department);
      const nov = (await analytics.weeklyHoursByDepartment(scopeA(), '2026-11')).filter((r) => r.dept === department);
      expect(dec).toEqual([expect.objectContaining({ week: 'W1' })]);
      expect(nov).toEqual([]);
    });
  });

  describe('API shape', () => {
    it('timestamps leave as ISO …Z; a date column leaves as YYYY-MM-DD', async () => {
      const person = await newLearner();
      const me = await signIn(app, person);
      await makeCourse(adminA, { assign: [person.id], lessons: 1 });
      const rows = (await me.get('/api/learner/courses').expect(200)).body.courses;
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(r.assignedAt).toMatch(ISO_INSTANT);

      const [{ day }] = await db.all<{ day: string }>(sql`SELECT ${indiaTodaySql()} AS day`);
      expect(day).toBe(TODAY);
    });
  });
});
