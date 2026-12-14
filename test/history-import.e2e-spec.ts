/**
 * Learning history import (0128, contract D1 to D9; CONTEXT.md History
 * import, External completion). An admin uploads the export of an old LMS: a
 * dry run (preview), the rows, the error report, the commit run by the job
 * handler (called directly, the way the tutor-ingest suite runs its job),
 * status, idempotency, undo, discard, tenancy, permissions, Learning hours and
 * Analytics on the ORIGINAL dates, and no Points, certificate, email or
 * notification.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as XLSX from 'xlsx';

import { DatabaseService } from '@/database/database.service';
import { HistoryImportQueue } from '@/modules/history-import/history-import.queue';
import { HistoryImportService } from '@/modules/history-import/history-import.service';
import { RetentionRepository } from '@/modules/retention/retention.repository';

import { createTestApp } from './app';
import { dbQuery, fixtures, indiaDayOfSql, newPerson, signIn, uniq, type Agent, type Person } from './helpers';
import { limitedAdmin } from './support/6';

describe('learning history import', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let learnerA: Agent;
  let jobs: HistoryImportService;
  let p1: Person; // active, with an employee id
  let p2: Person; // deactivated: a leaver's history is still history (D2)
  let p1Agent: Agent;
  const tag = uniq('h');
  const empId = `EMP-${tag}`;
  const dept = `History ${tag}`.slice(0, 60);
  const fire = `Fire Safety ${tag}`;
  const excel = `Excel ${tag}`;
  const gdpr = `GDPR ${tag}`;
  let firstFile: string;
  let batch1: number;

  const run = async (batchId: number, action: 'import' | 'undo') => {
    await app.get(HistoryImportQueue).drain();
    return jobs.process({ batchId, action });
  };
  const preview = (agent: Agent, content: string | Buffer, fields: Record<string, string> = {}, name = 'export.csv') => {
    let req = agent.post('/api/admin/history-imports/preview').attach('file', Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), name);
    for (const [k, v] of Object.entries({ source_name: 'Cornerstone (legacy)', default_hours: '1', ...fields })) req = req.field(k, v);
    return req;
  };
  const completions = (userId: number) => dbQuery<{
    id: number; title: string; source: string; connection_id: number | null; import_batch_id: number | null;
    hours: number; score: number | null; day: string; course_id: number | null; certificate_number: string | null;
  }>(
    `SELECT id, title, source, connection_id, import_batch_id, hours, score, ${indiaDayOfSql('completed_at')}::text AS day,
            course_id, certificate_number
       FROM external_completions WHERE user_id = $1 ORDER BY title`, [userId]);

  beforeAll(async () => {
    app = await createTestApp();
    jobs = app.get(HistoryImportService);
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    learnerA = await signIn(app, fx.A.learner);
    p1 = await newPerson(adminA, fx.A);
    p2 = await newPerson(adminA, fx.A);
    await dbQuery('INSERT INTO organization_departments (organization_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [fx.A.id, dept]);
    await dbQuery('UPDATE users SET employee_id = $2, department = $3 WHERE id = $1', [p1.id, empId, dept]);
    p1Agent = await signIn(app, p1);
    await dbQuery('UPDATE users SET is_active = 0 WHERE id = $1', [p2.id]);
    firstFile = [
      'Email,Employee ID,Course Title,Completion Date,Status,Score %,Time Spent,Certificate Number,Dept',
      `${p1.email.toUpperCase()},,${fire},04/03/2024,Completed,85%,1:30,CERT-1,Ops`,
      `,${empId},"${excel}",2024-05-10,passed,90,2,,Ops`,
      `${p2.email},,${gdpr},15 Jun 2024,,,,,Ops`,
      `ghost-${tag}@nowhere.test,,Ghost course,2024-01-01,completed,,,,Ops`,
      `${p1.email},,Broken date,31/02/2024,completed,,,,Ops`,
      `${p1.email},,Failed course,2024-02-02,Failed,20,,,Ops`,
      `${p1.email},,${fire},04/03/2024,completed,60,1:30,,Ops`,
      `=2+5@x.test,,=HYPERLINK("http://evil"),2024-01-01,completed,,,,Ops`,
      `${p1.email},,Future,01/01/2099,completed,,,,Ops`,
    ].join('\r\n');
  });
  afterAll(async () => {
    await app.get(HistoryImportQueue).drain();
    await app.close();
  });

  it('preview is a dry run: counts, detected columns, the sample with problems first, and nothing imported', async () => {
    const r = await preview(adminA, `﻿${firstFile}`).expect(200);
    const b = r.body.batch;
    batch1 = b.id;
    expect(b).toMatchObject({
      source_name: 'Cornerstone (legacy)', file_name: 'export.csv', status: 'previewed',
      counts: { rows: 9, ready: 3, updates: 0, duplicates: 1, unmatched: 2, skipped: 1, errors: 2 },
    });
    expect(b.columns.detected).toMatchObject({ email: 'Email', employee_id: 'Employee ID', course: 'Course Title', completed_on: 'Completion Date', status: 'Status', score: 'Score %', hours: 'Time Spent', certificate_number: 'Certificate Number' });
    expect(b.columns.unmapped).toEqual(['Dept']);
    expect(b.columns.headers).toHaveLength(9);
    expect(new Date(b.expires_at).getTime() - new Date(b.created_at).getTime()).toBeGreaterThan(6.9 * 86_400_000);
    expect(b.sample.map((s: { outcome: string }) => s.outcome)).toEqual(['error', 'error', 'unmatched', 'unmatched', 'skipped', 'duplicate', 'ready', 'ready', 'ready']);
    const fireRow = b.sample.find((s: { row: number }) => s.row === 2);
    expect(fireRow).toEqual({ row: 2, email: p1.email.toLowerCase(), employee_id: null, name: `${p1.firstName} Temp`, course: fire, completed_on: '2024-03-04', hours: 1.5, score: 85, provider: 'Cornerstone (legacy)', outcome: 'ready', reason: null });
    expect(b.sample.find((s: { row: number }) => s.row === 3)).toMatchObject({ email: null, employee_id: empId, name: `${p1.firstName} Temp`, outcome: 'ready', hours: 2, score: 90 });
    // The deactivated person is matched; empty hours take the batch default.
    expect(b.sample.find((s: { row: number }) => s.row === 4)).toMatchObject({ outcome: 'ready', hours: 1, completed_on: '2024-06-15' });
    expect(b.sample.find((s: { row: number }) => s.row === 8)).toMatchObject({ outcome: 'duplicate', reason: 'Same person, course and date as row 2.' });
    expect(b.sample.find((s: { row: number }) => s.row === 10)).toMatchObject({ outcome: 'error', reason: 'The completion date is in the future.' });
    expect(await completions(p1.id)).toEqual([]);
    expect(await dbQuery('SELECT id FROM users WHERE email = $1', [`ghost-${tag}@nowhere.test`])).toHaveLength(0);
  });

  it('rows: filter by outcome, page, and refuse an unknown outcome', async () => {
    const all = await adminA.get(`/api/admin/history-imports/${batch1}/rows`).expect(200);
    expect(all.body.total).toBe(9);
    expect(all.body.rows.map((r: { row: number }) => r.row)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const um = await adminA.get(`/api/admin/history-imports/${batch1}/rows`).query({ outcome: 'unmatched', limit: 1, offset: 1 }).expect(200);
    expect(um.body).toMatchObject({ total: 2, rows: [expect.objectContaining({ row: 9, outcome: 'unmatched' })] });
    await adminA.get(`/api/admin/history-imports/${batch1}/rows`).query({ outcome: 'bogus' }).expect(400);
  });

  it('errors.csv lists unmatched, error and skipped rows with the reason, formula cells neutralised', async () => {
    const r = await adminA.get(`/api/admin/history-imports/${batch1}/errors.csv`).buffer(true).parse((res, cb) => {
      let data = '';
      res.on('data', (c: Buffer) => { data += c.toString('utf8'); });
      res.on('end', () => cb(null, data));
    }).expect(200);
    expect(r.headers['content-type']).toMatch(/^text\/csv/);
    expect(r.headers['content-disposition']).toContain(`history-import-${batch1}-problems.csv`);
    const text = r.body as string;
    const lines = text.replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe('Row,Email,Employee ID,Course,Completed on,Hours,Score,Provider,Outcome,Reason');
    expect(lines).toHaveLength(1 + 5);
    expect(text).toContain("'=2+5@x.test");
    expect(text).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(text).not.toMatch(/(^|,)=/m);
    expect(text).toContain('31/02/2024');
    expect(text).toContain('Skipped: not completed.');
    expect(text).toContain('No one in your organisation has this email address.');
  });

  it('refuses bad files with the contract codes; a manual mapping fixes unrecognised headers; .xlsx works', async () => {
    const missing = await preview(adminA, 'Contact,Programme,When\na@x.test,X,2024-01-01').expect(400);
    expect(missing.body).toMatchObject({ code: 'IMPORT_MISSING_COLUMNS', missing: ['email', 'course', 'completed_on'], headers: ['Contact', 'Programme', 'When'] });
    const mapped = await preview(adminA, `Contact,Programme,When\n${p1.email},Mapped ${tag},2024-01-01`, { mapping: JSON.stringify({ email: 'Contact', course: 'Programme', completed_on: 'When' }) }).expect(200);
    expect(mapped.body.batch.counts).toMatchObject({ rows: 1, ready: 1 });
    expect((await preview(adminA, 'email,course,date\n').expect(400)).body.code).toBe('IMPORT_NO_ROWS');
    expect((await preview(adminA, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]), {}, 'old.xls').expect(400)).body.code).toBe('IMPORT_FILE_INVALID');
    expect((await adminA.post('/api/admin/history-imports/preview').field('source_name', 'X').expect(400)).body.code).toBe('IMPORT_FILE_INVALID');
    await preview(adminA, firstFile, { source_name: '' }).expect(400);
    await preview(adminA, firstFile, { source_name: 'x'.repeat(81) }).expect(400);
    await preview(adminA, firstFile, { date_format: 'XYZ' }).expect(400);
    await preview(adminA, firstFile, { mapping: '[1' }).expect(400);
    const big = Buffer.alloc(20 * 1024 * 1024 + 10, 0x61);
    expect((await preview(adminA, big).expect(400)).body.code).toBe('IMPORT_TOO_LARGE');
    // xlsx: date cells as serial numbers; MDY chosen for an ambiguous date.
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Email', 'Course', 'Completed On'], [p1.email, `Xlsx ${tag}`, 45355], [p1.email, `Xlsx2 ${tag}`, '03/04/2024']]), 'S');
    const xl = await preview(adminA, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer, { date_format: 'MDY' }, 'export.xlsx').expect(200);
    expect(xl.body.batch.sample.map((s: { completed_on: string }) => s.completed_on).sort()).toEqual(['2024-03-04', '2024-03-04']);
    // Tidy: these previews are discarded.
    for (const id of [mapped.body.batch.id, xl.body.batch.id]) await adminA.post(`/api/admin/history-imports/${id}/discard`).expect(200);
  });

  it("another organisation's batch is a 404 on every route; no permission is a 403", async () => {
    await adminB.get(`/api/admin/history-imports/${batch1}`).expect(404);
    await adminB.get(`/api/admin/history-imports/${batch1}/rows`).expect(404);
    await adminB.get(`/api/admin/history-imports/${batch1}/errors.csv`).expect(404);
    await adminB.post(`/api/admin/history-imports/${batch1}/commit`).expect(404);
    await adminB.post(`/api/admin/history-imports/${batch1}/discard`).expect(404);
    await adminB.post(`/api/admin/history-imports/${batch1}/undo`).expect(404);
    expect((await adminB.get('/api/admin/history-imports').expect(200)).body.batches.some((b: { id: number }) => b.id === batch1)).toBe(false);
    await adminA.get('/api/admin/history-imports/99999999').expect(404);

    await learnerA.get('/api/admin/history-imports').expect(403);
    const { agent } = await limitedAdmin(app, adminA, fx.A, ['view_reports']);
    await agent.get('/api/admin/history-imports').expect(403);
    await agent.get(`/api/admin/history-imports/${batch1}`).expect(403);
    await preview(agent, firstFile).expect(403);
    await agent.post(`/api/admin/history-imports/${batch1}/commit`).expect(403);
  });

  it('commit runs as a job: completions on their original dates, companion courses, hours in Learning hours and Analytics, no Points, certificate, email or notification', async () => {
    const pointsBefore = (await p1Agent.get('/api/learner/leaderboard').expect(200)).body.me?.allTimePoints ?? 0;
    const notesBefore = (await dbQuery('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = ANY($1)', [[p1.id, p2.id]]))[0].n;
    const mailBefore = (await dbQuery('SELECT COUNT(*)::int AS n FROM email_outbox WHERE user_id = ANY($1)', [[p1.id, p2.id]]))[0].n;

    const c = await adminA.post(`/api/admin/history-imports/${batch1}/commit`).expect(202);
    expect(c.body.batch).toMatchObject({ id: batch1, status: 'importing', progress: { done: 0, total: 3 } });
    await adminA.post(`/api/admin/history-imports/${batch1}/commit`).expect(409);
    await adminA.post(`/api/admin/history-imports/${batch1}/discard`).expect(409);
    await adminA.post(`/api/admin/history-imports/${batch1}/undo`).expect(409);

    expect(await run(batch1, 'import')).toBe('imported');
    const s = (await adminA.get(`/api/admin/history-imports/${batch1}`).expect(200)).body.batch;
    expect(s).toMatchObject({ status: 'imported', progress: { done: 3, total: 3 }, result: { created: 3, updated: 0, unchanged: 0, failed: 0, undone: 0 } });
    // Who checked and who imported (the admins' names, joined from users), and when it finished.
    const [adm] = await dbQuery<{ name: string }>("SELECT first_name || ' ' || last_name AS name FROM users WHERE id = $1", [fx.A.admin.id]);
    expect(s).toMatchObject({ created_by_name: adm.name, committed_by_name: adm.name, undone_at: null, error: null });
    expect(s.finished_at).toBeTruthy();
    expect(s.committed_at).toBeTruthy();
    // After the import only the problem rows are listed.
    const left = (await adminA.get(`/api/admin/history-imports/${batch1}/rows`).expect(200)).body;
    expect(left.total).toBe(5);
    expect(new Set(left.rows.map((r: { outcome: string }) => r.outcome))).toEqual(new Set(['unmatched', 'error', 'skipped']));
    expect(new Date(s.undo_until).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
    const list = (await adminA.get('/api/admin/history-imports').query({ limit: 5 }).expect(200)).body;
    expect(list.total).toBeGreaterThanOrEqual(3);
    expect(list.batches[0].created_at >= list.batches[list.batches.length - 1].created_at).toBe(true);

    const mine = await completions(p1.id);
    expect(mine.map((m) => [m.title, m.source, m.connection_id, m.import_batch_id, m.hours, m.score, m.day, m.certificate_number])).toEqual([
      [excel, 'import', null, batch1, 2, 90, '2024-05-10', null],
      [fire, 'import', null, batch1, 1.5, 85, '2024-03-04', 'CERT-1'],
    ]);
    expect(await completions(p2.id)).toEqual([expect.objectContaining({ title: gdpr, hours: 1, day: '2024-06-15' })]);

    // The learner's External completions tab: source and certificate fields.
    const ext = (await p1Agent.get('/api/learner/external-completions').expect(200)).body.completions;
    expect(ext.find((e: { title: string }) => e.title === fire)).toMatchObject({ provider: 'Cornerstone (legacy)', hours: 1.5, score: 85, source: 'import', certificate_number: 'CERT-1', certificate_expiry: null });

    // Companion courses: dated at the completion, left out of every course list like xAPI ones.
    const [comp] = await dbQuery<{ assigned: string; done: string }>(
      `SELECT ${indiaDayOfSql('a.assigned_at')}::text AS assigned, ${indiaDayOfSql('ulc.completed_at')}::text AS done
         FROM external_completions e JOIN courses c ON c.xapi_completion_id = e.id
         JOIN user_course_assignments a ON a.course_id = c.id AND a.user_id = e.user_id
         JOIN lessons l ON l.course_id = c.id JOIN user_lesson_completions ulc ON ulc.lesson_id = l.id AND ulc.user_id = e.user_id
        WHERE e.id = $1`, [mine[1].id]);
    expect(comp).toEqual({ assigned: '2024-03-04', done: '2024-03-04' });
    const courses = await p1Agent.get('/api/learner/courses').expect(200);
    expect(JSON.stringify(courses.body)).not.toContain(fire);
    const library = await adminA.get('/api/admin/courses').expect(200);
    expect(JSON.stringify(library.body)).not.toContain(fire);

    // Learning hours (all time) and the Analytics breakdown, on the original months.
    expect((await p1Agent.get('/api/learner/learning-hours').expect(200)).body.summary.allTime).toBe(3.5);
    const march = (await adminA.get('/api/admin/analytics/breakdown').query({ from: '2024-03-01', to: '2024-03-31' }).expect(200)).body;
    expect(march.learners.find((l: { id: number }) => l.id === p1.id)).toEqual(expect.objectContaining({ hours: 1.5 }));
    expect(march.departments.find((d: { department: string }) => d.department === dept)).toEqual(expect.objectContaining({ hours: 1.5 }));
    const may = (await adminA.get('/api/admin/analytics/breakdown').query({ from: '2024-05-01', to: '2024-05-31' }).expect(200)).body;
    expect(may.learners.find((l: { id: number }) => l.id === p1.id)).toEqual(expect.objectContaining({ hours: 2 }));
    const april = (await adminA.get('/api/admin/analytics/breakdown').query({ from: '2024-04-01', to: '2024-04-30' }).expect(200)).body;
    expect(april.learners.find((l: { id: number }) => l.id === p1.id)).toEqual(expect.objectContaining({ hours: 0 }));

    // No Points (D1), no certificate, no notification, no email.
    const ach = (await p1Agent.get('/api/learner/achievements').expect(200)).body;
    expect((ach.pointsHistory as Array<{ detail?: string; rule?: string }>).some((h) => JSON.stringify(h).includes(tag))).toBe(false);
    expect((await p1Agent.get('/api/learner/leaderboard').expect(200)).body.me?.allTimePoints ?? 0).toBe(pointsBefore);
    expect(await dbQuery('SELECT id FROM user_badges WHERE user_id = $1', [p1.id])).toHaveLength(0);
    expect(await dbQuery('SELECT ct.id FROM certificates ct JOIN courses co ON co.id = ct.course_id WHERE co.name LIKE $1', [`%${tag}%`])).toHaveLength(0);
    expect((await dbQuery('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = ANY($1)', [[p1.id, p2.id]]))[0].n).toBe(notesBefore);
    expect((await dbQuery('SELECT COUNT(*)::int AS n FROM email_outbox WHERE user_id = ANY($1)', [[p1.id, p2.id]]))[0].n).toBe(mailBefore);

    // The staged rows that were imported are gone (D8); problem rows stay for the report.
    expect((await dbQuery('SELECT outcome FROM history_import_rows WHERE batch_id = $1 ORDER BY row_no', [batch1])).map((r) => r.outcome))
      .toEqual(['unmatched', 'error', 'skipped', 'unmatched', 'error']);
    await adminA.get(`/api/admin/history-imports/${batch1}/errors.csv`).expect(200);

    // Counts only in the Activity Log.
    const [act] = await dbQuery<{ detail: string }>("SELECT detail FROM activity_log WHERE type = 'history_import.committed' AND subject_id = $1", [batch1]);
    expect(act.detail).toBe('Learning history imported: 3 added, 0 updated, 0 not saved');
  });

  let batch2: number;
  it('the same file again imports nothing (422); a better score is an update, best kept and first date kept', async () => {
    const again = await preview(adminA, firstFile).expect(200);
    expect(again.body.batch.counts).toMatchObject({ ready: 0, updates: 0, duplicates: 4 });
    const nothing = await adminA.post(`/api/admin/history-imports/${again.body.batch.id}/commit`).expect(422);
    expect(nothing.body.code).toBe('IMPORT_NOTHING_TO_IMPORT');

    const better = [
      'email,course,completed on,score,provider',
      `${p1.email},${fire.toLowerCase()},2024-03-04,95,Cornerstone (legacy)`,
      `${p1.email},${excel},2024-05-10,50,Cornerstone (legacy)`,
    ].join('\n');
    const r = await preview(adminA, better, { source_name: 'Second upload' }).expect(200);
    batch2 = r.body.batch.id;
    expect(r.body.batch.counts).toMatchObject({ updates: 1, duplicates: 1, ready: 0 });
    await adminA.post(`/api/admin/history-imports/${batch2}/commit`).expect(202);
    expect(await run(batch2, 'import')).toBe('imported');
    expect((await adminA.get(`/api/admin/history-imports/${batch2}`).expect(200)).body.batch.result).toMatchObject({ created: 0, updated: 1, failed: 0 });
    const mine = await completions(p1.id);
    expect(mine.map((m) => [m.title, m.score, m.import_batch_id, m.day])).toEqual([[excel, 90, batch1, '2024-05-10'], [fire, 95, batch1, '2024-03-04']]);
    // The job delivered twice changes nothing.
    expect(await run(batch2, 'import')).toBe('imported');
    expect(await completions(p1.id)).toHaveLength(2);
  });

  it('a worker crash mid-job is resumed without writing a row twice', async () => {
    const file = ['email,course,completed on', ...[1, 2, 3, 4].map((i) => `${p1.email},Resume ${i} ${tag},2024-07-0${i}`)].join('\n');
    const id = (await preview(adminA, file).expect(200)).body.batch.id;
    await adminA.post(`/api/admin/history-imports/${id}/commit`).expect(202);
    // The first run wrote two rows, then the worker died.
    const repo = (jobs as unknown as { repository: { nextWork: (b: number, n: number) => Promise<unknown[]>; writeRow: (...a: unknown[]) => Promise<string> } }).repository;
    const scope = { organizationId: fx.A.id, platformOrganizationId: fx.platform.id };
    for (const row of await repo.nextWork(id, 2)) await repo.writeRow(scope, id, row, fx.A.admin.id);
    expect((await adminA.get(`/api/admin/history-imports/${id}`).expect(200)).body.batch.status).toBe('importing');
    // A stalled run is found by the housekeeping and sent again.
    await dbQuery("UPDATE history_import_batches SET updated_at = now() - interval '1 hour' WHERE id = $1", [id]);
    expect((await jobs.housekeeping()).resent).toBeGreaterThanOrEqual(1);
    expect(await run(id, 'import')).toBe('imported');
    const b = (await adminA.get(`/api/admin/history-imports/${id}`).expect(200)).body.batch;
    expect(b.result).toMatchObject({ created: 4, updated: 0, failed: 0 });
    expect((await completions(p1.id)).filter((m) => m.title.startsWith('Resume'))).toHaveLength(4);
    expect(await dbQuery('SELECT c.id FROM courses c JOIN external_completions e ON e.id = c.xapi_completion_id WHERE e.import_batch_id = $1', [id])).toHaveLength(4);
  });

  it('discard: only a preview; its rows are deleted; it cannot be committed afterwards', async () => {
    const id = (await preview(adminA, firstFile.replace(fire, `Other ${tag}`)).expect(200)).body.batch.id;
    const d = await adminA.post(`/api/admin/history-imports/${id}/discard`).expect(200);
    expect(d.body.batch.status).toBe('discarded');
    expect(await dbQuery('SELECT id FROM history_import_rows WHERE batch_id = $1', [id])).toHaveLength(0);
    expect((await adminA.post(`/api/admin/history-imports/${id}/discard`).expect(409)).body.code).toBe('IMPORT_NOT_PREVIEWED');
    expect((await adminA.post(`/api/admin/history-imports/${id}/commit`).expect(409)).body.code).toBe('IMPORT_NOT_PREVIEWED');
  });

  it('an expired preview cannot be committed; housekeeping expires it and deletes its rows', async () => {
    const id = (await preview(adminA, firstFile.replace(fire, `Late ${tag}`)).expect(200)).body.batch.id;
    await dbQuery("UPDATE history_import_batches SET expires_at = now() - interval '1 minute' WHERE id = $1", [id]);
    expect((await adminA.get(`/api/admin/history-imports/${id}`).expect(200)).body.batch.status).toBe('expired');
    expect((await adminA.post(`/api/admin/history-imports/${id}/commit`).expect(409)).body.code).toBe('IMPORT_NOT_PREVIEWED');
    await jobs.housekeeping();
    expect((await dbQuery('SELECT status FROM history_import_batches WHERE id = $1', [id]))[0].status).toBe('expired');
    expect(await dbQuery('SELECT id FROM history_import_rows WHERE batch_id = $1', [id])).toHaveLength(0);
  });

  it('imported history is hours, never a learning day, streak day or weekly-goal progress (lead decision 2026-12-14)', async () => {
    const p3 = await newPerson(adminA, fx.A);
    await dbQuery('UPDATE users SET weekly_goal_minutes = 30 WHERE id = $1', [p3.id]);
    const p3Agent = await signIn(app, p3);
    const indiaDay = (back: number) => new Date(Date.now() + 5.5 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
    const [today, yesterday, before] = [indiaDay(0), indiaDay(1), indiaDay(2)];
    const notesBefore = (await dbQuery('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1', [p3.id]))[0].n;
    const file = [
      'Email,Course,Completed on,Hours',
      `${p3.email},Recent A ${tag},${today},2`,
      `${p3.email},Recent B ${tag},${yesterday},1`,
      `${p3.email},Recent C ${tag},${before},1`,
    ].join('\n');
    const b = (await preview(adminA, file, { default_hours: '0' }, 'recent.csv').expect(200)).body.batch;
    expect(b.counts).toMatchObject({ ready: 3 });
    await adminA.post(`/api/admin/history-imports/${b.id}/commit`).expect(202);
    expect(await run(b.id, 'import')).toBe('imported');

    // Hours: counted, on their original days.
    expect((await p3Agent.get('/api/learner/learning-hours').expect(200)).body.summary.allTime).toBe(4);
    // Not a learning day: no streak, not learned today, nothing toward the weekly goal.
    const dash = (await p3Agent.get('/api/learner/dashboard').expect(200)).body;
    expect(dash.streak).toBe(0);
    expect(dash.learned_today).toBe(false);
    expect(dash.weekly_goal).toMatchObject({ goal_minutes: 30, minutes_this_week: 0, streak: expect.anything() });
    expect(dash.weekly_goal.pct).toBe(0);
    const goal = (await p3Agent.get('/api/learner/goal').expect(200)).body.weekly_goal;
    expect(goal.minutes_this_week).toBe(0);
    // My progress by date range: minutes yes, days learned and weeks on goal no.
    const range = (await p3Agent.get('/api/learner/progress/range').query({ from: before, to: today }).expect(200)).body;
    expect(range.tiles.learningMinutes).toBe(240);
    expect(range.tiles.daysLearned).toBe(0);
    expect(range.streak).toMatchObject({ current: 0, longestInRange: 0, learnedToday: false });
    expect(range.goals.weekly.weeksMet).toBe(0);
    // No streak or goal notification, after the Home visit that would send one.
    expect((await dbQuery('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1', [p3.id]))[0].n).toBe(notesBefore);
    expect(await dbQuery("SELECT id FROM user_badges WHERE user_id = $1", [p3.id])).toHaveLength(0);

    // A real lesson today is still a learning day (the rule only leaves out imported history).
    const [lesson] = await dbQuery<{ id: number }>(
      `WITH c AS (INSERT INTO courses (organization_id, name, is_active) VALUES ($1, $2, 1) RETURNING id),
            m AS (INSERT INTO course_modules (organization_id, course_id, title, sort_order, is_active) SELECT $1, id, 'M', 0, 1 FROM c RETURNING id, course_id)
       INSERT INTO lessons (organization_id, course_id, module_id, title, content_type, duration_minutes, sort_order, is_preview, is_active)
       SELECT $1, course_id, id, 'L', 'text', 10, 0, 0, 1 FROM m RETURNING id`, [fx.A.id, `Control ${tag}`]);
    await dbQuery('INSERT INTO user_lesson_completions (organization_id, user_id, lesson_id, completed_at) VALUES ($1, $2, $3, now())', [fx.A.id, p3.id, lesson.id]);
    const after = (await p3Agent.get('/api/learner/dashboard').expect(200)).body;
    expect(after.streak).toBe(1);
    expect(after.learned_today).toBe(true);
  });

  it('undo removes only what a batch CREATED, with its companion courses; 30-day window; audit-logged', async () => {
    // Batch 2 only updated a score: undoing it removes nothing.
    expect((await adminA.post(`/api/admin/history-imports/${batch2}/undo`).expect(202)).body.batch.status).toBe('undoing');
    expect(await run(batch2, 'undo')).toBe('undone');
    expect(await completions(p1.id)).toEqual(expect.arrayContaining([expect.objectContaining({ title: fire, score: 95 })]));
    expect((await adminA.post(`/api/admin/history-imports/${batch2}/undo`).expect(409)).body.code).toBe('IMPORT_NOT_IMPORTED');

    const courseIds = (await dbQuery<{ id: number }>('SELECT c.id FROM courses c JOIN external_completions e ON e.id = c.xapi_completion_id WHERE e.import_batch_id = $1', [batch1])).map((r) => r.id);
    expect(courseIds).toHaveLength(3);
    // Past 30 days: refused.
    await dbQuery("UPDATE history_import_batches SET undo_until = now() - interval '1 minute' WHERE id = $1", [batch1]);
    expect((await adminA.post(`/api/admin/history-imports/${batch1}/undo`).expect(409)).body.code).toBe('IMPORT_UNDO_EXPIRED');
    await dbQuery("UPDATE history_import_batches SET undo_until = now() + interval '1 day' WHERE id = $1", [batch1]);
    await adminA.post(`/api/admin/history-imports/${batch1}/undo`).expect(202);
    expect(await run(batch1, 'undo')).toBe('undone');
    const b = (await adminA.get(`/api/admin/history-imports/${batch1}`).expect(200)).body.batch;
    expect(b).toMatchObject({ status: 'undone', undo_until: null, result: expect.objectContaining({ created: 3, undone: 3 }) });
    expect((await completions(p1.id)).filter((m) => m.title === fire || m.title === excel)).toEqual([]);
    expect(await completions(p2.id)).toEqual([]);
    expect(await dbQuery('SELECT id FROM courses WHERE id = ANY($1)', [courseIds])).toHaveLength(0);
    expect(await dbQuery('SELECT id FROM user_course_assignments WHERE course_id = ANY($1)', [courseIds])).toHaveLength(0);
    expect((await p1Agent.get('/api/learner/learning-hours').expect(200)).body.summary.allTime).toBe(4 /* the four Resume rows at 1 h each */);
    const [act] = await dbQuery<{ detail: string }>("SELECT detail FROM activity_log WHERE type = 'history_import.undone' AND subject_id = $1", [batch1]);
    expect(act.detail).toBe('Learning history import undone: 3 removed');
  });

  it('erasure: anonymising a person clears their imported certificate number and deletes staged rows naming them', async () => {
    const file = `email,course,completed on,certificate number\n${p2.email},Erase ${tag},2024-08-01,CERT-ERASE`;
    const id = (await preview(adminA, file).expect(200)).body.batch.id;
    await adminA.post(`/api/admin/history-imports/${id}/commit`).expect(202);
    await run(id, 'import');
    const pending = (await preview(adminA, file.replace('Erase', 'Pending')).expect(200)).body.batch.id;
    expect(await dbQuery('SELECT id FROM history_import_rows WHERE batch_id = $1', [pending])).toHaveLength(1);
    await new RetentionRepository(app.get(DatabaseService)).anonymizeUser(p2.id);
    const kept = await completions(p2.id);
    expect(kept).toEqual([expect.objectContaining({ title: `Erase ${tag}`, certificate_number: null })]);
    expect(await dbQuery('SELECT id FROM history_import_rows WHERE batch_id = $1', [pending])).toHaveLength(0);
  });
});
