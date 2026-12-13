/**
 * Insight (CONTEXT.md §12) and the activity log (§11): the admin dashboard,
 * Action Required + nudge, Recent Activity, the analytics page at every
 * granularity, the reports builder (group / individual / comparison) and its
 * .xlsx exports, the legacy report reads, and the audit-backed activity log
 * for a tenant and for the platform.
 */
import { localDay } from '@/tz';
import { addDays } from '@/modules/progress-range/range';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Response } from 'supertest';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent } from './helpers';
import { limitedAdmin, makeCourse, waitFor } from './support/6';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Collect a binary body into a Buffer (supertest does not parse xlsx). */
function binary(res: Response, cb: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

function expectXlsx(r: Response & { body: Buffer }) {
  expect(r.status).toBe(200);
  expect(r.headers['content-type']).toContain(XLSX);
  expect(r.headers['content-disposition']).toMatch(/^attachment; filename=".+\.xlsx"$/);
  expect(String(r.headers['access-control-expose-headers'])).toMatch(/Content-Disposition/i);
  // An .xlsx is a zip: it starts with the PK signature.
  expect(r.body.subarray(0, 2).toString()).toBe('PK');
  expect(r.body.length).toBeGreaterThan(1000);
}

describe('reports and analytics', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let course: Awaited<ReturnType<typeof makeCourse>>;
  let learnerId: number;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    const p = await newPerson(adminA, fx.A);
    learnerId = p.id;
    course = await makeCourse(adminA, [learnerId]);
    // Action Required lists the 25 oldest rows; other specs add not-started
    // assignments to org A, so date this one first to keep the test order-proof.
    await dbQuery("UPDATE user_course_assignments SET assigned_at = '2000-01-01T00:00:00Z' WHERE user_id = $1 AND course_id = $2", [learnerId, course.id]);
  });
  afterAll(async () => { await app.close(); });

  describe('dashboard', () => {
    it('returns the KPI blocks counted from this organization only', async () => {
      const r = await adminA.get('/api/admin/dashboard').expect(200);
      expect(r.body).toEqual(expect.objectContaining({
        stats: expect.any(Object), headline: expect.any(Object), engagement: expect.any(Object),
        statusBreakdown: expect.any(Array), deptCompletion: expect.any(Array),
      }));
      const [{ n }] = await dbQuery<{ n: number }>(
        // The dashboard's definition (analytics.repository dashboardCounts): every
        // PUBLISHED course the org owns, incl. session companion courses and archived
        // ones (owner question raised 2026-11-20 whether those two should count).
        "SELECT COUNT(*)::int AS n FROM courses WHERE organization_id = $1 AND is_active = 1", [fx.A.id]);
      expect(r.body.stats.totalCourses).toBe(n);
      // Org B never sees org A's course.
      const b = await adminB.get('/api/admin/dashboard').expect(200);
      const [{ nb }] = await dbQuery<{ nb: number }>(
        "SELECT COUNT(*)::int AS nb FROM courses WHERE organization_id = $1 AND session_id IS NULL AND archived_at IS NULL", [fx.B.id]);
      expect(b.body.stats.totalCourses).toBe(nb);
    });

    it('lists the not-started assignment in Action Required, and a nudge notifies only that learner', async () => {
      const r = await adminA.get('/api/admin/dashboard/action-required').expect(200);
      const item = r.body.items.find((i: { user_id: number; course_id: number }) => i.user_id === learnerId && i.course_id === course.id);
      expect(item).toEqual(expect.objectContaining({ kind: 'not-started', progress: 0, action: 'Send nudge', course_name: course.name }));

      const n = await adminA.post('/api/admin/dashboard/nudge').send({ user_id: learnerId, course_id: course.id }).expect(200);
      expect(n.body).toEqual({ ok: true });
      const rows = await waitFor(async () => {
        const x = await dbQuery("SELECT user_id, organization_id, subject_id FROM notifications WHERE type = 'course_nudge' AND user_id = $1", [learnerId]);
        return x.length ? x : null;
      });
      expect(rows).toEqual([expect.objectContaining({ organization_id: fx.A.id, subject_id: course.id })]);
    });

    it('refuses a nudge for a learner/course that is not an assignment in the caller org (404)', async () => {
      await adminB.post('/api/admin/dashboard/nudge').send({ user_id: learnerId, course_id: course.id }).expect(404);
      await adminA.post('/api/admin/dashboard/nudge').send({ user_id: fx.A.learner2.id, course_id: course.id }).expect(404);
      await adminA.post('/api/admin/dashboard/nudge').send({ user_id: 'x', course_id: course.id }).expect(400);
    });

    it('shows Recent Activity for the org, newest first, and never the other org', async () => {
      const r = await adminA.get('/api/admin/dashboard/activity').query({ limit: 50 }).expect(200);
      expect(r.body.total).toBeGreaterThan(0);
      const types = r.body.activity.map((a: { type: string; subject_id: number }) => `${a.type}:${a.subject_id}`);
      expect(types).toEqual(expect.arrayContaining([`course_published:${course.id}`, `learning_assigned:${course.id}`]));
      const b = await adminB.get('/api/admin/dashboard/activity').query({ limit: 50 }).expect(200);
      expect(b.body.activity.some((a: { subject_type: string; subject_id: number }) => a.subject_type === 'course' && a.subject_id === course.id)).toBe(false);
      const limited = await adminA.get('/api/admin/dashboard/activity').query({ limit: 1 }).expect(200);
      expect(limited.body.activity).toHaveLength(1);
    });
  });

  describe('analytics', () => {
    it('answers every granularity, weekly keyed by Monday week-starts', async () => {
      for (const g of ['weekly', 'monthly', 'quarterly', 'half-yearly', 'yearly', 'multi-year']) {
        const r = await adminA.get('/api/admin/analytics').query({ granularity: g }).expect(200);
        expect(r.body.granularity).toBe(g);
        expect(r.body.periods.length).toBeGreaterThan(0);
        for (const s of ['hours', 'enrollments', 'completions', 'learnersJoined', 'learnersActive', 'certificates']) {
          expect(r.body.series[s]).toHaveLength(r.body.periods.length);
        }
        expect(typeof r.body.sufficient).toBe('boolean');
      }
      const w = await adminA.get('/api/admin/analytics').query({ granularity: 'weekly' }).expect(200);
      for (const p of w.body.periods) {
        expect(p.key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(new Date(`${p.key}T00:00:00Z`).getUTCDay()).toBe(1);
      }
      // Default is monthly; an unknown granularity is refused.
      expect((await adminA.get('/api/admin/analytics').expect(200)).body.granularity).toBe('monthly');
      await adminA.get('/api/admin/analytics').query({ granularity: 'daily' }).expect(400);
    });

    it('records the dashboard figures nightly and serves them back as levels per period (0127, 2026-12-13)', async () => {
      const { DatabaseService } = await import('@/database/database.service');
      const { AnalyticsService } = await import('@/modules/reports/analytics.service');
      const { OrganizationsService } = await import('@/modules/organizations/organizations.service');
      const { KpiSnapshotsRepository } = await import('@/modules/kpi-snapshots/kpi-snapshots.repository');
      const { KpiSnapshotsService } = await import('@/modules/kpi-snapshots/kpi-snapshots.service');
      const job = new KpiSnapshotsService(
        new KpiSnapshotsRepository(app.get(DatabaseService)),
        app.get(AnalyticsService),
        app.get(OrganizationsService),
      );
      const day = localDay(new Date());
      const { recorded, failed } = await job.recordAll();
      expect(failed).toBe(0);
      expect(recorded).toBeGreaterThanOrEqual(2);
      // Today's row equals the dashboard tile it is the history of; a second run overwrites.
      await job.recordAll();
      const head = (await adminA.get('/api/admin/dashboard').expect(200)).body.headline;
      const rows = await dbQuery(
        'SELECT completion_rate, in_progress, overdue, total_learners FROM org_kpi_snapshots WHERE organization_id = $1 AND day = $2::date',
        [fx.A.id, day],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        completion_rate: head.completionRate, in_progress: head.inProgress,
        overdue: head.overdue, total_learners: head.totalLearners,
      });
      // The platform organization is never recorded.
      expect(await dbQuery('SELECT 1 FROM org_kpi_snapshots s JOIN organizations o ON o.id = s.organization_id WHERE o.is_platform')).toHaveLength(0);

      // An older record in an earlier month: the month shows its LAST stored day; a month with none is null.
      const lastMonthEnd = `${day.slice(0, 7)}-01`;
      await dbQuery(
        `INSERT INTO org_kpi_snapshots (organization_id, day, total_learners, completion_rate, in_progress, overdue)
         VALUES ($1, ($2::date - 20), 5, 11, 3, 7), ($1, ($2::date - 1), 5, 22, 4, 9)
         ON CONFLICT DO NOTHING`,
        [fx.A.id, lastMonthEnd],
      );
      const r = await adminA.get('/api/admin/analytics').query({ granularity: 'monthly' }).expect(200);
      const { periods, series } = r.body;
      for (const s of ['completionRate', 'inProgress', 'overdue']) expect(series[s]).toHaveLength(periods.length);
      const now = periods.length - 1;
      expect(periods[now].key).toBe(day.slice(0, 7));
      expect(series.completionRate[now]).toBe(head.completionRate);
      expect(series.overdue[now]).toBe(head.overdue);
      expect(series.completionRate[now - 1]).toBe(22);
      expect(series.overdue[now - 1]).toBe(9);
      expect(series.inProgress.slice(0, Math.max(0, now - 2)).every((v: number | null) => v === null)).toBe(true);

      // Org B never sees org A's records.
      const b = await adminB.get('/api/admin/analytics').query({ granularity: 'monthly' }).expect(200);
      expect(b.body.series.completionRate.at(-2)).not.toBe(22);
    });

    it('says the trend is insufficient with fewer than three periods of hours, and sufficient once there are three', async () => {
      // Org B: no learning at all yet -> not a trend.
      const before = await adminB.get('/api/admin/analytics').query({ granularity: 'monthly' }).expect(200);
      expect(before.body.sufficient).toBe(false);

      // A learner in org B with completions in three different months.
      const p = await newPerson(adminB, fx.B);
      const c = await makeCourse(adminB, [p.id]);
      const extra: number[] = [];
      for (const t of ['L2', 'L3']) {
        const l = await adminB.post(`/api/admin/modules/${c.moduleId}/lessons`)
          .send({ title: t, content_type: 'link', content_url: 'https://example.test/x', duration_minutes: 60 }).expect(201);
        extra.push(l.body.lesson.id);
      }
      const lessons = [c.lessonId, ...extra];
      await dbQuery("UPDATE user_course_assignments SET assigned_at = now() - interval '120 days' WHERE user_id = $1 AND course_id = $2", [p.id, c.id]);
      for (const [i, lessonId] of lessons.entries()) {
        await dbQuery(
          `INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1, $2, now() - ($3 || ' days')::interval, $4)`,
          [p.id, lessonId, String(i * 40), fx.B.id],
        );
      }
      const after = await adminB.get('/api/admin/analytics').query({ granularity: 'monthly' }).expect(200);
      expect(after.body.series.hours.filter((h: number) => h > 0).length).toBeGreaterThanOrEqual(3);
      expect(after.body.sufficient).toBe(true);
      expect(after.body.engagement.totalHours).toBeGreaterThanOrEqual(2.5);
      // Org A's analytics did not pick any of it up.
      const a = await adminA.get('/api/admin/analytics').query({ granularity: 'monthly' }).expect(200);
      expect(a.body.learnerEngagement.some((l: { id: number }) => l.id === p.id)).toBe(false);
    });

    it('reaches July-December 2023 with history=full, and breaks it down by department and learner', async () => {
      const p = await newPerson(adminB, fx.B);
      const gone = await newPerson(adminB, fx.B);
      const c = await makeCourse(adminB, [p.id, gone.id]);
      await dbQuery('UPDATE users SET department = $2 WHERE id = $1', [p.id, 'History 2023']);
      await dbQuery('UPDATE lessons SET duration_minutes = 60 WHERE id = $1', [c.lessonId]);
      // 23:00 UTC on 30 June is 1 July in India: the first day counts.
      await dbQuery("UPDATE user_course_assignments SET assigned_at = '2023-06-30T23:00:00Z' WHERE course_id = $1", [c.id]);
      for (const [user, at] of [[p.id, '2023-06-30T23:00:00Z'], [gone.id, '2023-12-31T10:00:00Z']] as const) {
        await dbQuery('INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1, $2, $3, $4)', [user, c.lessonId, at, fx.B.id]);
      }
      await dbQuery('UPDATE users SET is_active = 0 WHERE id = $1', [gone.id]);

      const short = await adminB.get('/api/admin/analytics').query({ granularity: 'monthly' }).expect(200);
      expect(short.body.periods.length).toBeLessThanOrEqual(18);
      const full = await adminB.get('/api/admin/analytics').query({ granularity: 'monthly', history: 'full' }).expect(200);
      expect(full.body.periods.map((x: { key: string }) => x.key)).toEqual(expect.arrayContaining(['2023-07', '2023-12']));
      expect(full.body.series.hours).toHaveLength(full.body.periods.length);
      await adminB.get('/api/admin/analytics').query({ history: 'some' }).expect(400);

      const r = await adminB.get('/api/admin/analytics/breakdown').query({ from: '2023-07-01', to: '2023-12-31' }).expect(200);
      const me = r.body.learners.find((l: { id: number }) => l.id === p.id);
      expect(me).toEqual(expect.objectContaining({ department: 'History 2023', hours: 1, activeDays: 1, enrolments: 1 }));
      expect(me.email).toBeUndefined();
      expect(r.body.departments.find((d: { department: string }) => d.department === 'History 2023'))
        .toEqual(expect.objectContaining({ learners: 1, activeLearners: 1, hours: 1, enrolments: 1 }));
      // The deactivated learner is not listed, and their hour is still accounted for.
      expect(r.body.learners.some((l: { id: number }) => l.id === gone.id)).toBe(false);
      expect(r.body.others).toEqual({ people: 1, hours: 1 });
      // Departments plus others = the trend for the same months.
      const trend = full.body.periods.reduce((n: number, x: { key: string }, i: number) =>
        (x.key >= '2023-07' && x.key <= '2023-12' ? n + full.body.series.hours[i] : n), 0);
      const depts = r.body.departments.reduce((n: number, d: { hours: number }) => n + d.hours, 0);
      expect(depts + r.body.others.hours).toBeCloseTo(trend, 1);

      // The next half holds none of it; another organisation never sees it.
      const next = await adminB.get('/api/admin/analytics/breakdown').query({ from: '2024-01-01', to: '2024-06-30' }).expect(200);
      expect(next.body.learners.find((l: { id: number }) => l.id === p.id)).toEqual(expect.objectContaining({ hours: 0, enrolments: 0, activeDays: 0 }));
      const a = await adminA.get('/api/admin/analytics/breakdown').query({ from: '2023-07-01', to: '2023-12-31' }).expect(200);
      expect(a.body.learners.some((l: { id: number }) => l.id === p.id)).toBe(false);
    });

    it('refuses a breakdown range that is missing, reversed, in the future or over ten years', async () => {
      const ask = (q: Record<string, string>) => adminA.get('/api/admin/analytics/breakdown').query(q).expect(422);
      expect((await ask({})).body.code).toBe('RANGE_INVALID');
      expect((await ask({ from: '2024-02-01', to: '2024-01-01' })).body.code).toBe('RANGE_INVALID');
      expect((await ask({ from: '2024-01-01', to: addDays(localDay(), 1) })).body.code).toBe('RANGE_FUTURE');
      expect((await ask({ from: '2010-01-01', to: '2024-01-01' })).body.code).toBe('RANGE_TOO_LONG');
    });
  });

  describe('reports builder', () => {
    it('offers the five report types, the windows, dimensions, metrics and the org learners', async () => {
      const r = await adminA.get('/api/admin/reports/options').expect(200);
      expect(r.body.types.map((t: { key: string }) => t.key)).toEqual(['completion', 'hours', 'assessment', 'attendance', 'trainer']);
      expect(r.body.windows.map((w: { key: string }) => w.key)).toEqual(['month', 'quarter', 'year', 'all', 'custom']);
      expect(r.body.dimensions.map((d: { key: string }) => d.key)).toEqual(expect.arrayContaining(['department', 'individual']));
      expect(r.body.learners.some((l: { id: number }) => l.id === learnerId)).toBe(true);
      expect(r.body.learners.some((l: { id: number }) => l.id === fx.B.learner.id)).toBe(false);
    });

    it('builds a group report with one section per type', async () => {
      const types = ['completion', 'hours', 'assessment', 'attendance', 'trainer'];
      const r = await adminA.post('/api/admin/reports/group').send({ types, window: 'all' }).expect(200);
      expect(r.body.window).toBe('All time');
      expect(r.body.reports.map((s: { key: string }) => s.key)).toEqual(types);
      for (const s of r.body.reports) {
        expect(s).toEqual(expect.objectContaining({ title: expect.any(String), kpis: expect.any(Array), columns: expect.any(Array), rows: expect.any(Array), totalRows: expect.any(Number) }));
      }
      const completion = r.body.reports[0];
      expect(completion.rows.some((row: string[]) => row.includes(course.name))).toBe(true);
      // A filter that matches nobody is an empty report, not an error.
      const empty = await adminA.post('/api/admin/reports/group').send({ types: ['completion'], department: 'No Such Dept' }).expect(200);
      expect(empty.body.reports[0].rows).toHaveLength(0);
      // Nothing ticked, or an unknown type, is refused.
      await adminA.post('/api/admin/reports/group').send({ types: [] }).expect(400);
      await adminA.post('/api/admin/reports/group').send({ types: ['certificates'] }).expect(400);
    });

    it('builds an individual report for one of the org learners, and nothing for another org person', async () => {
      const r = await adminA.post('/api/admin/reports/individual').send({ user_id: learnerId }).expect(200);
      expect(r.body.person).toEqual(expect.objectContaining({ id: learnerId }));
      expect(r.body.report.rows).toEqual([expect.arrayContaining([course.name, '0%', 'Not started'])]);
      const cross = await adminB.post('/api/admin/reports/individual').send({ user_id: learnerId }).expect(200);
      expect(cross.body.person).toBeNull();
      expect(cross.body.report).toBeNull();
    });

    it('builds a comparison of N items by M metrics', async () => {
      const r = await adminA.post('/api/admin/reports/comparison')
        .send({ dimension: 'department', items: ['Engineering'], metrics: ['completion', 'hours', 'enrolments'] }).expect(200);
      expect(r.body.reports.map((s: { key: string }) => s.key)).toEqual(['cmp-completion', 'cmp-hours', 'cmp-enrolments']);
      expect(r.body.reports[0].rows[0][0]).toBe('Engineering');
      // Each compared item says how many learners it holds (2026-12-11).
      expect(r.body.items).toEqual([expect.objectContaining({ key: 'Engineering', label: 'Engineering', members: expect.any(Number) })]);
      // No attempts is a dash, never 0%.
      const none = await adminA.post('/api/admin/reports/comparison')
        .send({ dimension: 'department', items: ['No Such Dept'], metrics: ['score', 'certificates'], window: 'month' }).expect(200);
      expect(none.body.reports[0].rows[0][1]).toBe('—');
      expect(none.body.reports[1].rows[0][1]).toBe('0');
      expect(none.body.reports[0].previous).toEqual(expect.objectContaining({ range: expect.any(Object), kpis: expect.any(Array) }));
      await adminA.post('/api/admin/reports/comparison').send({ dimension: 'department', items: Array.from({ length: 13 }, (_, i) => `D${i}`), metrics: ['hours'] }).expect(400);
      await adminA.post('/api/admin/reports/comparison').send({ dimension: 'planet', items: ['x'], metrics: ['hours'] }).expect(400);
    });

    it('takes a custom period, checks it, and compares with the days before (2026-12-11)', async () => {
      const today = localDay();
      const from = addDays(today, -29);
      const r = await adminA.post('/api/admin/reports/group')
        .send({ types: ['completion', 'attendance'], window: 'custom', from, to: today }).expect(200);
      expect(r.body.range).toEqual({ from, to: today });
      expect(r.body.window).toMatch(/ – /);
      expect(r.body.reports[0].previous.range).toEqual({ from: addDays(from, -30), to: addDays(from, -1) });
      expect(r.body.reports[0].kpis.map((k: { label: string }) => k.label)).toEqual(['Completions', 'Enrolments in period', 'Completion rate', 'Avg best score']);
      // All time has no dates and nothing before it.
      const all = await adminA.post('/api/admin/reports/group').send({ types: ['completion'], window: 'all' }).expect(200);
      expect(all.body.range).toBeNull();
      expect(all.body.reports[0].previous).toBeUndefined();
      // Refused ranges say why, on the field.
      const future = await adminA.post('/api/admin/reports/comparison')
        .send({ dimension: 'department', items: ['Engineering'], metrics: ['hours'], window: 'custom', from: today, to: addDays(today, 1) }).expect(422);
      expect(future.body.code).toBe('RANGE_FUTURE');
      const missing = await adminA.post('/api/admin/reports/individual').send({ user_id: learnerId, window: 'custom', from }).expect(422);
      expect(missing.body.code).toBe('RANGE_INVALID');
      const reversed = await adminA.post('/api/admin/reports/group').send({ types: ['hours'], window: 'custom', from: today, to: from }).expect(422);
      expect(reversed.body.code).toBe('RANGE_INVALID');
      // The download takes the same period.
      expectXlsx(await adminA.post('/api/admin/reports/group/export').send({ types: ['hours'], window: 'custom', from, to: today }).buffer(true).parse(binary) as never);
    });

    it('breaks a group report down by department, and counts only the filtered people in sessions (2026-12-11)', async () => {
      const opts = await adminA.get('/api/admin/reports/options').expect(200);
      expect(opts.body.groupBy.map((g: { key: string }) => g.key)).toEqual(['department', 'location', 'job_level', 'job_role']);
      const types = ['completion', 'hours', 'assessment', 'attendance', 'trainer'];
      const r = await adminA.post('/api/admin/reports/group').send({ types, window: 'all', group_by: 'department' }).expect(200);
      const [completion, hours, assessment, attendance, trainer] = r.body.reports;
      expect(completion.breakdown.columns).toEqual(['Department', 'Learners', 'Enrolments', 'Completions', 'Completion rate', 'Avg best score']);
      expect(completion.breakdown.rows.map((row: string[]) => row[0])).toContain('Engineering');
      expect(completion.breakdown.total[0]).toBe('All');
      // The breakdown adds up to the section: enrolments per department sum to the total.
      const sum = completion.breakdown.rows.reduce((a: number, row: number[]) => a + Number(row[2]), 0);
      expect(sum).toBe(Number(completion.breakdown.total[2]));
      expect(hours.breakdown.columns[0]).toBe('Department');
      expect(assessment.breakdown.columns).toEqual(['Department', 'Attempts', 'Passed', 'Pass rate', 'Avg attempt score']);
      expect(attendance.breakdown.columns).toEqual(['Department', 'Enrolled', 'Present', 'Attendance rate']);
      expect(trainer.breakdown).toBeUndefined();
      // No breakdown unless asked for; an unknown one is refused.
      const plain = await adminA.post('/api/admin/reports/group').send({ types: ['completion'], window: 'all' }).expect(200);
      expect(plain.body.reports[0].breakdown).toBeUndefined();
      await adminA.post('/api/admin/reports/group').send({ types: ['completion'], group_by: 'planet' }).expect(400);
      // A department nobody is in has no sessions either (sessions used to ignore the filter).
      const none = await adminA.post('/api/admin/reports/group').send({ types: ['attendance', 'trainer'], window: 'all', department: 'No Such Dept' }).expect(200);
      expect(none.body.reports[0].rows).toHaveLength(0);
      expect(none.body.reports[1].rows).toHaveLength(0);
      expectXlsx(await adminA.post('/api/admin/reports/group/export').send({ types: ['completion', 'attendance'], group_by: 'location' }).buffer(true).parse(binary) as never);
    });

    it('downloads all three reports as .xlsx with the filename readable cross-origin', async () => {
      expectXlsx(await adminA.post('/api/admin/reports/group/export').send({ types: ['completion', 'hours'] }).buffer(true).parse(binary) as never);
      const ind = await adminA.post('/api/admin/reports/individual/export').send({ user_id: learnerId }).buffer(true).parse(binary);
      expectXlsx(ind as never);
      expect(ind.headers['content-disposition']).toMatch(/Individual/);
      expectXlsx(await adminA.post('/api/admin/reports/comparison/export').send({ dimension: 'department', items: ['Engineering'], metrics: ['hours'] }).buffer(true).parse(binary) as never);
      expectXlsx(await adminA.get('/api/admin/export').buffer(true).parse(binary) as never);
    });
  });

  describe('the older report reads', () => {
    it('reports, departments, leaderboard and learning-hours answer for the org only', async () => {
      const rep = await adminA.get('/api/admin/reports').expect(200);
      expect(rep.body).toEqual(expect.objectContaining({ stats: expect.any(Object), statusBreakdown: expect.any(Array), deptCompletion: expect.any(Array) }));
      const dep = await adminA.get('/api/admin/departments').expect(200);
      expect(dep.body.departments.find((d: { dept: string }) => d.dept === 'Engineering')).toBeTruthy();
      const lb = await adminA.get('/api/admin/leaderboard').expect(200);
      const ids = lb.body.learners.map((l: { id: number }) => l.id);
      expect(ids).toEqual(expect.arrayContaining([fx.A.learner.id, learnerId]));
      expect(ids).not.toContain(fx.B.learner.id);
      const lh = await adminA.get('/api/admin/learning-hours').expect(200);
      expect(lh.body).toEqual(expect.objectContaining({ stats: expect.any(Object), learners: expect.any(Array) }));
      expect(lh.body.learners.map((l: { id: number }) => l.id)).not.toContain(fx.B.learner.id);
    });
  });

  describe('the admin leaderboard extras and feed (v2 admin board, 2026-12-08)', () => {
    it('adds streak, courses, badges, quarter points and weekly gain; lists opted-out learners apart; feeds real events for this org only', async () => {
      const p = await newPerson(adminA, fx.A);
      const c = await makeCourse(adminA, [p.id]);
      // A lesson done today: the one-lesson course is complete (no assessment), and the streak is 1.
      await dbQuery('INSERT INTO user_lesson_completions (organization_id, user_id, lesson_id, completed_at) VALUES ($1, $2, $3, now())', [fx.A.id, p.id, c.lessonId]);
      await dbQuery("INSERT INTO user_badges (organization_id, user_id, badge_key, earned_at) VALUES ($1, $2, 'first_steps', now())", [fx.A.id, p.id]);
      // Another organization's badge must appear in neither response.
      await dbQuery("INSERT INTO user_badges (organization_id, user_id, badge_key, earned_at) VALUES ($1, $2, 'scholar', now() + interval '1 minute') ON CONFLICT DO NOTHING", [fx.B.id, fx.B.learner.id]);
      const hidden = await newPerson(adminA, fx.A);
      await dbQuery('UPDATE users SET leaderboard_hidden = 1 WHERE id = $1', [hidden.id]);

      const lb = await adminA.get('/api/admin/leaderboard').expect(200);
      const me = lb.body.learners.find((l: { id: number }) => l.id === p.id);
      expect(me).toEqual(expect.objectContaining({
        streak: 1,
        quarterPoints: expect.any(Number),
        weekGain: { all: expect.any(Number), month: expect.any(Number), quarter: expect.any(Number) },
        coursesCompleted: { all: 1, month: 1, quarter: 1 },
        badgeList: [expect.objectContaining({ key: 'first_steps', label: 'First Steps', icon: 'target' })],
      }));
      expect(me.weekGain.all).toBe(me.allTimePoints);
      expect(me.quarterPoints).toBe(me.allTimePoints);
      // Opted out: not ranked, but listed apart for the admin.
      expect(lb.body.learners.map((l: { id: number }) => l.id)).not.toContain(hidden.id);
      expect(lb.body.optedOut).toEqual(expect.arrayContaining([expect.objectContaining({ id: hidden.id, optedOut: true, streak: 0 })]));
      // Org B's badge (and its learner) appear nowhere. Not "no scholar at all":
      // org A's own fixture learner can earn Scholar earlier in a full run.
      expect([...lb.body.learners, ...lb.body.optedOut].map((l: { id: number }) => l.id)).not.toContain(fx.B.learner.id);
      const badgeOwners = [...lb.body.learners, ...lb.body.optedOut]
        .filter((l: { badgeList?: { key: string }[] }) => (l.badgeList ?? []).some((b) => b.key === 'scholar'))
        .map((l: { id: number }) => l.id);
      if (badgeOwners.length) {
        const own = await dbQuery<{ user_id: number }>(
          "SELECT user_id FROM user_badges WHERE organization_id = $1 AND badge_key = 'scholar' AND user_id = ANY($2::int[])",
          [fx.A.id, badgeOwners]);
        expect(own.map((r) => r.user_id).sort()).toEqual([...badgeOwners].sort());
      }

      const feed = await adminA.get('/api/admin/leaderboard/feed').expect(200);
      expect(feed.body.achievements.length).toBeLessThanOrEqual(6);
      const mine = feed.body.achievements.filter((a: { userId: number }) => a.userId === p.id);
      expect(mine).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'badge', title: 'First Steps', name: expect.stringContaining(' ') }),
        expect.objectContaining({ type: 'course', title: c.name }),
      ]));
      expect(feed.body.achievements.map((a: { userId: number }) => a.userId)).not.toContain(fx.B.learner.id);
      const feedB = await adminB.get('/api/admin/leaderboard/feed').expect(200);
      expect(feedB.body.achievements.map((a: { userId: number }) => a.userId)).not.toContain(p.id);
    });

    it('refuses the feed to a learner and to the learner-portal manager', async () => {
      for (const who of [await signIn(app, fx.A.learner), await signIn(app, fx.A.manager)]) {
        await who.get('/api/admin/leaderboard/feed').expect(403);
      }
    });
  });

  describe('who may read insight', () => {
    it('refuses the learner-portal manager and a learner on every admin insight route', async () => {
      const manager = await signIn(app, fx.A.manager);
      const learner = await signIn(app, fx.A.learner);
      for (const who of [manager, learner]) {
        for (const p of ['/api/admin/dashboard', '/api/admin/analytics', '/api/admin/reports/options', '/api/admin/activity', '/api/admin/export']) {
          await who.get(p).expect(403);
        }
        await who.post('/api/admin/reports/group').send({ types: ['completion'] }).expect(403);
      }
    });

    it('a role without view_reports keeps the dashboard but not the reports; one without view_dashboard the reverse', async () => {
      const dashOnly = await limitedAdmin(app, adminA, fx.A, ['view_dashboard']);
      await dashOnly.agent.get('/api/admin/dashboard').expect(200);
      await dashOnly.agent.get('/api/admin/analytics').expect(403);
      await dashOnly.agent.get('/api/admin/analytics/breakdown').expect(403);
      await dashOnly.agent.post('/api/admin/reports/individual').send({ user_id: learnerId }).expect(403);
      await dashOnly.agent.get('/api/admin/activity').expect(403);

      const reportsOnly = await limitedAdmin(app, adminA, fx.A, ['view_reports']);
      await reportsOnly.agent.get('/api/admin/analytics').expect(200);
      await reportsOnly.agent.get('/api/admin/dashboard').expect(403);
      await reportsOnly.agent.get('/api/admin/dashboard/action-required').expect(403);
      await reportsOnly.agent.post('/api/admin/dashboard/nudge').send({ user_id: learnerId, course_id: course.id }).expect(403);
    });
  });

  describe('activity log (audit)', () => {
    it('lists change requests only, includes refusals, and stays inside the org', async () => {
      // A refused write: a tenant admin reaching a platform route.
      await adminA.post('/api/platform/incidents').send({ title: 'not allowed' }).expect(403);
      const refused = await waitFor(async () => {
        const r = await adminA.get('/api/admin/activity').query({ outcome: 'failure', limit: 100 });
        return r.body.entries?.find((e: { path: string; status_code: number }) => e.path === '/api/platform/incidents' && e.status_code === 403) ?? null;
      });
      expect(refused).toEqual(expect.objectContaining({ method: 'POST', outcome: 'failure', organization_id: fx.A.id, actor_user_id: fx.A.admin.id }));

      const all = await adminA.get('/api/admin/activity').query({ limit: 100 }).expect(200);
      expect(all.body.total).toBeGreaterThan(0);
      for (const e of all.body.entries) {
        expect(e.method).not.toBe('GET');
        expect(e.organization_id).toBe(fx.A.id);
        // Credentials never reach the log.
        expect(JSON.stringify(e.summary ?? {})).not.toMatch(/E2e-Passw0rd/);
      }
      expect(all.body.entries.some((e: { route: string; entity_id: number }) => e.route === '/api/admin/courses/:courseId/modules' && e.entity_id === course.id)).toBe(true);

      // The org id on the query is ignored for a tenant.
      const sneaky = await adminA.get('/api/admin/activity').query({ organization_id: fx.B.id, limit: 100 }).expect(200);
      for (const e of sneaky.body.entries) expect(e.organization_id).toBe(fx.A.id);

      const opts = await adminA.get('/api/admin/activity/options').expect(200);
      expect(opts.body.entities).toEqual(expect.arrayContaining(['courses']));
      expect(opts.body.actors.map((a: { id: number }) => a.id)).toContain(fx.A.admin.id);
      expect(opts.body.actors.map((a: { id: number }) => a.id)).not.toContain(fx.B.admin.id);
    });

    it('the platform sees every organization, can narrow to one, and a tenant admin cannot reach it', async () => {
      const sa = await signIn(app, fx.platform.admin);
      const all = await sa.get('/api/platform/activity').query({ limit: 100 }).expect(200);
      const orgs = new Set(all.body.entries.map((e: { organization_id: number }) => e.organization_id));
      expect(orgs.has(fx.A.id)).toBe(true);
      expect(orgs.has(fx.B.id)).toBe(true);
      const onlyB = await sa.get('/api/platform/activity').query({ organization_id: fx.B.id, limit: 100 }).expect(200);
      expect(onlyB.body.entries.length).toBeGreaterThan(0);
      for (const e of onlyB.body.entries) expect(e.organization_id).toBe(fx.B.id);
      const opts = await sa.get('/api/platform/activity/options').expect(200);
      expect(opts.body.organizations.map((o: { id: number }) => o.id)).toEqual(expect.arrayContaining([fx.A.id, fx.B.id]));
      await adminA.get('/api/platform/activity').expect(403);
      await adminA.get('/api/platform/activity/options').expect(403);
    });
  });
});
