/**
 * Direct HR system import (0120): Workspace -> Integrations -> HR system.
 * A fake BambooHR is served from this file on HR_TEST_BASE_URL
 * (runtime-env.js), at /bamboohr/api/gateway.php/<subdomain>/v1/...
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';

import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { RUNTIME_DIR } = require('./runtime-env') as { RUNTIME_DIR: string };
import { dbQuery, fixtures, signIn, uniq, type Agent } from './helpers';
import { provisionOrg, type ThrowawayOrg } from './support/1';

const KEY = 'bamboo_e2e_key_9876';
const SUB = 'acme';

const hr: { employees: Record<string, unknown>[] } = { employees: [] };

function startFakeBamboo(): Promise<Server> {
  const port = Number(new URL(process.env.HR_TEST_BASE_URL as string).port);
  const server = createServer((req, res) => {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const m = /^\/bamboohr\/api\/gateway\.php\/([^/]+)\/v1\/([^?]+)/.exec(req.url ?? '');
    if (!m) return send(404);
    if (m[1] !== SUB) return send(404);
    if (req.headers.authorization !== `Basic ${Buffer.from(`${KEY}:x`).toString('base64')}`) return send(401);
    const path = m[2];
    if (path === 'meta/fields') {
      return send(200, ['firstName', 'lastName', 'workEmail', 'employeeNumber', 'department', 'location', 'jobTitle', 'supervisorEId', 'status', 'ssn', 'customLevel', 'costCentre', 'mobilePhone']
        .map((alias, i) => ({ id: i + 1, name: alias, type: 'text', alias })));
    }
    if (path === 'employees/directory') return send(200, { employees: hr.employees });
    if (path === 'reports/custom' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const wanted: string[] = JSON.parse(body).fields;
        send(200, { employees: hr.employees.map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => wanted.includes(k)))) });
      });
      return;
    }
    send(404);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

describe('HR system import by the organization admin (0120)', () => {
  const fx = fixtures();
  let app: NestExpressApplication;
  let sa: Agent;
  let adminA: Agent;
  let fake: Server;
  let S: ThrowawayOrg;
  let domain: string;
  const e = (local: string) => `${local}@${domain}`;
  const ids: Record<string, number> = {};

  async function waitForRead(agent: Agent) {
    for (let i = 0; i < 100; i++) {
      const r = await agent.get('/api/admin/integrations/hr').expect(200);
      if (r.body.connection.fetch.state !== 'running') return r.body.connection;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error('the HR read did not finish');
  }

  beforeAll(async () => {
    fake = await startFakeBamboo();
    app = await createTestApp();
    sa = await signIn(app, fx.platform.admin);
    adminA = await signIn(app, fx.A.admin);
    S = await provisionOrg(app, sa, { seatLimit: 3 });
    domain = `${uniq('hri').toLowerCase()}.e2e.test`;

    // The organization's own lists.
    const [loc] = await dbQuery("INSERT INTO organization_locations (organization_id, name) VALUES ($1, 'Pune') ON CONFLICT (organization_id, lower(name)) DO UPDATE SET is_active = 1 RETURNING id", [S.id]);
    const [lvl] = await dbQuery("INSERT INTO organization_job_levels (organization_id, name) VALUES ($1, 'Senior') ON CONFLICT (organization_id, lower(name)) DO UPDATE SET is_active = 1 RETURNING id", [S.id]);
    const [eng] = await dbQuery("INSERT INTO organization_departments (organization_id, name) VALUES ($1, 'Engineering') ON CONFLICT (organization_id, lower(name)) DO UPDATE SET is_active = 1 RETURNING id", [S.id]);
    const [aLoc] = await dbQuery("INSERT INTO organization_locations (organization_id, name) VALUES ($1, 'Pune') ON CONFLICT (organization_id, lower(name)) DO UPDATE SET name = EXCLUDED.name RETURNING id", [fx.A.id]);
    Object.assign(ids, { pune: loc.id, senior: lvl.id, engineering: eng.id, otherOrgLocation: aLoc.id });

    // Already here: Kim (same email as an HR record) and Lee (has left in HR).
    for (const [first, local] of [['Kim', 'kim'], ['Lee', 'lee']]) {
      await S.adminAgent.post('/api/admin/users').send({ first_name: first, last_name: 'Here', email: e(local), department: 'Engineering' }).expect(201);
    }
    hr.employees = [
      { id: '1', firstName: 'Asha', lastName: 'Rao', workEmail: e('asha'), employeeNumber: 'E-1', department: 'engineering', location: 'Pune', jobTitle: 'Engineer', supervisorEId: '2', status: 'Active', customLevel: 'Senior', ssn: '123-45-6789' },
      { id: '2', firstName: 'Bina', lastName: 'Boss', workEmail: e('bina'), department: 'Engg Ops', location: 'Pune', jobTitle: 'Head', status: 'Active', ssn: '987-65-4321' },
      { id: '3', firstName: 'Kim', lastName: 'Here', workEmail: e('kim'), department: 'Engineering', status: 'Active', jobTitle: 'Analyst' },
      { id: '4', firstName: 'Lee', lastName: 'Here', workEmail: e('lee'), department: 'Gone Dept', status: 'Inactive' },
      { id: '5', firstName: 'Nia', lastName: 'Soon', workEmail: e('nia'), status: 'Pending start' },
    ];
  });
  afterAll(async () => {
    await app.close();
    await new Promise((r) => fake.close(r));
  });

  it('only an admin with Manage integrations, in their own organization', async () => {
    const empty = await S.adminAgent.get('/api/admin/integrations/hr').expect(200);
    expect(empty.body.connection).toBeNull();
    expect(empty.body.providers.map((p: { id: string }) => p.id)).toEqual(['bamboohr', 'breathe', 'workable', 'zoho_people', 'factorialhr', 'bitrix24']);
    const learner = await signIn(app, fx.A.learner);
    await learner.get('/api/admin/integrations/hr').expect(403);
  });

  it('refuses unusable details and wrong keys with plain reasons, saving nothing', async () => {
    const bad = await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'bamboohr', values: { subdomain: 'evil.com#', api_key: KEY } }).expect(422);
    expect(bad.body.errors.subdomain).toBeDefined();
    const wrongKey = await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'bamboohr', values: { subdomain: SUB, api_key: 'nope' } }).expect(422);
    expect(wrongKey.body).toEqual(expect.objectContaining({ code: 'HR_INVALID_API_KEY' }));
    expect(wrongKey.body.message).toMatch(/BambooHR did not accept this key/);
    const wrongSub = await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'bamboohr', values: { subdomain: 'globex', api_key: KEY } }).expect(422);
    expect(wrongSub.body.code).toBe('HR_WRONG_SUBDOMAIN');
    await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'zoho', values: {} }).expect(400);
    const after = await S.adminAgent.get('/api/admin/integrations/hr').expect(200);
    expect(after.body.connection).toBeNull();
    await S.adminAgent.get('/api/admin/integrations/hr/matching').expect(404);
  });

  it('connects, keeps the key encrypted, reads employees in the background and drops sensitive fields', async () => {
    const res = await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'bamboohr', values: { subdomain: 'https://ACME.bamboohr.com/home', api_key: KEY } }).expect(200);
    expect(res.body.connection).toEqual(expect.objectContaining({ provider: 'bamboohr', key_last4: '9876', config: { subdomain: SUB } }));
    expect(JSON.stringify(res.body)).not.toContain(KEY);
    const conn = await waitForRead(S.adminAgent);
    expect(conn.fetch.state).toBe('idle');
    expect(conn.staged).toEqual(expect.objectContaining({ count: 5, keep_days: 7 }));

    const [row] = await dbQuery('SELECT credentials_enc, staged_enc, field_catalogue::text AS cat FROM organization_hr_connections WHERE organization_id = $1', [S.id]);
    expect(row.credentials_enc).not.toContain(KEY);
    expect(row.staged_enc).not.toContain('Asha');
    expect(row.cat).not.toMatch(/Asha|ssn/);

    // The Activity Log never stores the key (it once did, 2026-12-12)...
    await new Promise((r) => setTimeout(r, 300));
    const audit = await dbQuery("SELECT summary::text AS s FROM audit_log WHERE path = '/api/admin/integrations/hr' AND method = 'PUT' AND organization_id = $1", [S.id]);
    const withKey = audit.filter((a) => a.s.includes('api_key'));
    expect(withKey.length).toBeGreaterThan(0);
    for (const a of audit) expect(a.s).not.toContain(KEY);
    for (const a of withKey) expect(JSON.parse(a.s).values.api_key).toBe('[redacted]');
    // ...and 0122 scrubs keys stored before the fix (HR import and HRIS Hub shapes).
    const leaked = 'leaked_key_for_test_0122';
    await dbQuery(
      `INSERT INTO audit_log (organization_id, actor_name, method, route, path, action, status_code, outcome, summary) VALUES
        ($1, 'Old row', 'PUT', '/api/admin/integrations/hr', '/api/admin/integrations/hr', 'update', 200, 'success', $2::jsonb),
        ($1, 'Old row', 'PUT', '/api/platform/organizations/:organizationId/hris', '/api/platform/organizations/7/hris', 'update', 200, 'success', $3::jsonb)`,
      [S.id, JSON.stringify({ provider: 'breathe', values: { api_key: leaked, environment: 'sandbox' } }), JSON.stringify({ api_key: leaked, hub_tenant: 'x' })],
    );
    await dbQuery(readFileSync(join(__dirname, '../src/database/migrations/0122_audit_redact_api_keys.sql'), 'utf8'));
    const old = await dbQuery("SELECT summary::text AS s FROM audit_log WHERE actor_name = 'Old row' AND organization_id = $1", [S.id]);
    expect(old).toHaveLength(2);
    for (const o of old) expect(o.s).not.toContain(leaked);
    expect(old.map((o) => JSON.parse(o.s))).toEqual(expect.arrayContaining([
      { provider: 'breathe', values: { api_key: '[redacted]', environment: 'sandbox' } },
      { api_key: '[redacted]', hub_tenant: 'x' },
    ]));

    // Another organization sees nothing of it.
    const other = await adminA.get('/api/admin/integrations/hr').expect(200);
    expect(other.body.connection?.account_name ?? null).not.toBe(SUB);
    // A second HR system needs the first disconnected.
    const second = await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'breathe', values: { environment: 'sandbox', api_key: 'x' } }).expect(409);
    expect(second.body.code).toBe('HR_OTHER_PROVIDER');
  });

  it('blocks the import until every department, location, job level and status matches the organization\'s own', async () => {
    // Automatic AI matching (0121) ran with the read: what it set is labelled, with its reason.
    const first = await S.adminAgent.get('/api/admin/integrations/hr/matching').expect(200);
    expect(first.body.ai).toEqual(expect.objectContaining({ state: 'done', model: 'google/gemini-3.5-flash' }));
    expect(first.body.ai.applied).toBeGreaterThan(0);
    const aiFields = first.body.fields.filter((f: { origin: string }) => f.origin === 'ai');
    const lists = ['department', 'location', 'job_level', 'status'];
    const aiValues = lists.flatMap((l) => first.body.values[l].filter((v: { origin: string }) => v.origin === 'ai').map((v: object) => ({ ...v, list: l })));
    expect(aiFields.length + aiValues.length).toBe(first.body.ai.applied);
    for (const x of [...aiFields, ...aiValues]) expect(x.ai).toEqual(expect.objectContaining({ confidence: expect.any(Number), reason: expect.any(String) }));
    // An AI match only ever points at the organization's own entries.
    for (const v of aiValues.filter((x: { list: string }) => x.list !== 'status')) expect(first.body.lists[v.list].map((e: { id: number }) => e.id)).toContain(v.match.id);
    // The admin can undo every AI choice; the rest of this test matches by hand.
    const undo: { fields: Record<string, null>; values: Record<string, Record<string, null>> } = { fields: {}, values: {} };
    for (const f of aiFields) undo.fields[f.key] = null;
    for (const v of aiValues) (undo.values[v.list] ??= {})[v.value] = null;
    const undone = await S.adminAgent.put('/api/admin/integrations/hr/matching').send(undo).expect(200);
    expect(undone.body.fields.filter((f: { origin: string }) => f.origin === 'ai')).toEqual([]);

    const m = await S.adminAgent.get('/api/admin/integrations/hr/matching').expect(200);
    const field = (k: string) => m.body.fields.find((f: { key: string }) => f.key === k);
    // The data check: mandatory fields (job role included), counts and next steps.
    const health = Object.fromEntries(m.body.health.map((h: { key: string }) => [h.key, h]));
    expect(health.job_role).toEqual(expect.objectContaining({ required: true, from: 'jobTitle', state: 'partly', people: 4, filled: 3, message: '1 person of 4 has no job role.' }));
    expect(health.email).toEqual(expect.objectContaining({ required: true, state: 'ok' }));
    expect(health.employee_id.required).toBe(false);
    expect(field('job_role').required).toBe(true);
    await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ fields: { first_name: null } }).expect(422);
    // Job role may be left to the review table (filled per person there), then matched again.
    await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ fields: { job_role: null } }).expect(200);
    await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ fields: { job_role: 'jobTitle' } }).expect(200);
    expect(field('first_name')).toEqual(expect.objectContaining({ from: 'firstName', origin: 'template', required: true }));
    expect(m.body.catalogue.map((c: { path: string }) => c.path)).not.toContain('ssn');
    expect(m.body.ready).toBe(false);
    const problems = m.body.problems.map((p: { field: string; value?: string }) => `${p.field}:${p.value ?? ''}`);
    expect(problems).toEqual(expect.arrayContaining(['department:Engg Ops', 'status:Pending start']));
    expect(problems).not.toContain('department:Gone Dept'); // only a leaver has it
    const preview = await S.adminAgent.post('/api/admin/integrations/hr/preview').expect(422);
    expect(preview.body.code).toBe('HR_NOT_READY');

    // Only the organization's own entries; required fields cannot be dropped.
    await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ values: { location: { Pune: ids.otherOrgLocation } } }).expect(422);
    await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ fields: { email: null } }).expect(422);
    await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ fields: { first_name: 'notAField' } }).expect(422);
    await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ values: { status: { 'Pending start': 'SOMETHING' } } }).expect(422);

    // Phase 2: AI suggestions see shapes and the organization's own list names,
    // never a person's details, and only real, open items come back.
    expect(m.body.ai_available).toBe(true);
    const aiLog = join(RUNTIME_DIR, 'ai-requests.jsonl');
    const before = existsSync(aiLog) ? readFileSync(aiLog, 'utf8').length : 0;
    const ai = await S.adminAgent.post('/api/admin/integrations/hr/matching/suggest').expect(200);
    expect(ai.body.model).toBe('google/gemini-3.5-flash');
    const openKeys = m.body.fields.filter((f: { from: string | null }) => !f.from).map((f: { key: string }) => f.key);
    for (const f of ai.body.fields) expect(openKeys).toContain(f.key);
    for (const v of ai.body.values) expect(['department:Engg Ops', 'status:Pending start']).toContain(`${v.list}:${v.value}`);
    const sent = readFileSync(aiLog, 'utf8').slice(before);
    expect(sent).toContain('hr_matching');
    for (const secret of ['Asha', 'Rao', 'Bina', e('asha'), 'E-1', '123-45-6789']) expect(sent).not.toContain(secret);
    await (await signIn(app, fx.A.learner)).post('/api/admin/integrations/hr/matching/suggest').expect(403);

    const saved = await S.adminAgent.put('/api/admin/integrations/hr/matching').send({
      fields: { job_level: 'customLevel', employee_id: 'employeeNumber' },
      values: { department: { 'Engg Ops': ids.engineering }, status: { 'Pending start': 'PENDING' } },
    }).expect(200);
    expect(saved.body.problems).toEqual([]);
    expect(saved.body.ready).toBe(true);
    expect(saved.body.values.department.find((v: { value: string }) => v.value === 'Engg Ops').origin).toBe('you');
  });

  it('previews without writing: new people, a link by email, the leaver with a box, not-yet-started skipped, seat limit', async () => {
    const before = await dbQuery('SELECT count(*)::int AS n FROM users WHERE organization_id = $1', [S.id]);
    const res = await S.adminAgent.post('/api/admin/integrations/hr/preview').expect(200);
    // 3 learner seats: Kim and Lee use 2, so one new person fits.
    expect(res.body.counts).toEqual(expect.objectContaining({ create: 1, update: 1, leavers: 1, skipped_pending: 1, no_seat: 1 }));
    expect(res.body.plan.leavers).toEqual([expect.objectContaining({ email: e('lee'), can_deactivate: true })]);
    expect(res.body.plan.update[0]).toEqual(expect.objectContaining({ email: e('kim'), link: true }));
    // Already in Spectra: linked for the first time by work email, not re-synced.
    expect(res.body.plan).toEqual(expect.objectContaining({ linked_count: 1, resynced_count: 0 }));
    const after = await dbQuery('SELECT count(*)::int AS n FROM users WHERE organization_id = $1', [S.id]);
    expect(after[0].n).toBe(before[0].n);
  });

  it('imports: creates within seats with every matched field, links by email, deactivates only the ticked leaver, then clears the employee data', async () => {
    await dbQuery('UPDATE organizations SET seat_limit = 10 WHERE id = $1', [S.id]);
    const [lee] = await dbQuery('SELECT id FROM users WHERE email = $1', [e('lee')]);
    const res = await S.adminAgent.post('/api/admin/integrations/hr/import').send({ deactivate_user_ids: [lee.id] }).expect(200);
    expect(res.body.summary).toEqual(expect.objectContaining({ created: 2, updated: 1, deactivated: 1, failed: 0 }));

    const people = await dbQuery(
      `SELECT u.email, u.hub_id, u.remote_id, u.department_id, u.location_id, u.job_level_id, u.job_level, u.job_role,
              u.employee_id, u.is_active, m.email AS manager
         FROM users u LEFT JOIN users m ON m.id = u.manager_id
        WHERE u.organization_id = $1 AND u.email LIKE $2 ORDER BY u.email`,
      [S.id, `%@${domain}`],
    );
    const by = Object.fromEntries(people.map((p) => [p.email.split('@')[0], p]));
    expect(by.asha).toEqual(expect.objectContaining({ hub_id: 'bamboohr:1', remote_id: '1', department_id: ids.engineering, location_id: ids.pune, job_level_id: ids.senior, job_level: 'Senior', job_role: 'Engineer', employee_id: 'E-1', manager: e('bina') }));
    expect(by.bina).toEqual(expect.objectContaining({ hub_id: 'bamboohr:2', department_id: ids.engineering }));
    expect(by.kim).toEqual(expect.objectContaining({ hub_id: 'bamboohr:3', job_role: 'Analyst' }));
    expect(by.lee.is_active).toBe(0);
    expect(by.nia).toBeUndefined();

    const [row] = await dbQuery('SELECT staged_enc, last_import_summary FROM organization_hr_connections WHERE organization_id = $1', [S.id]);
    expect(row.staged_enc).toBeNull();
    expect(row.last_import_summary).toEqual(expect.objectContaining({ created: 2, deactivated: 1 }));
    const acts = await dbQuery("SELECT type FROM activity_log WHERE organization_id = $1 AND type LIKE 'hr_%' ORDER BY id", [S.id]);
    expect(acts.map((a) => a.type)).toEqual(['hr_connection.connected', 'hr_import.completed']);
    const [welcome] = await dbQuery("SELECT count(*)::int AS n FROM email_outbox WHERE organization_id = $1 AND type = 'welcome' AND to_email IN ($2, $3)", [S.id, e('asha'), e('bina')]);
    expect(welcome.n).toBe(2);

    // The data is gone: matching needs a fresh read.
    const gone = await S.adminAgent.get('/api/admin/integrations/hr/matching').expect(409);
    expect(gone.body.code).toBe('HR_NOT_READ');
  });

  it('reads again with the saved matches; an admin\'s job level edit is kept; leavers left unticked stay active', async () => {
    const [asha] = await dbQuery('SELECT id, email FROM users WHERE email = $1', [e('asha')]);
    await S.adminAgent.put(`/api/admin/users/${asha.id}`).send({ first_name: 'Asha', last_name: 'Rao', email: asha.email, department: 'Engineering', job_role: 'Engineer', job_level: null }).expect(200);
    const [locked] = await dbQuery('SELECT hris_locked_fields FROM users WHERE id = $1', [asha.id]);
    expect(locked.hris_locked_fields).toEqual(expect.arrayContaining(['job_level']));

    hr.employees = hr.employees.map((x) => (x.id === '3' ? { ...x, status: 'Inactive' } : x));
    hr.employees.push({ id: '6', firstName: 'Zed', lastName: 'Norole', workEmail: e('zed'), department: 'Engineering', status: 'Active' });
    await S.adminAgent.post('/api/admin/integrations/hr/fetch').expect(202);
    await waitForRead(S.adminAgent);
    const m = await S.adminAgent.get('/api/admin/integrations/hr/matching').expect(200);
    expect(m.body.ready).toBe(true);
    const roleCheck = m.body.health.find((h: { key: string }) => h.key === 'job_role');
    expect(roleCheck.state).toBe('partly');
    expect(roleCheck.action).toContain('left out of the import');
    const preview = await S.adminAgent.post('/api/admin/integrations/hr/preview').expect(200);
    // A new person with no job role can't be imported, with the reason.
    expect(preview.body.plan.problems).toEqual(expect.arrayContaining([expect.objectContaining({ email: e('zed'), reason: expect.stringContaining('No job role') })]));
    // Asha: imported before, HR's level differs but the admin's edit is kept: up to date, with why.
    expect(preview.body.plan.unchanged_people).toEqual(expect.arrayContaining([expect.objectContaining({ email: e('asha'), reason: expect.stringContaining('job level') })]));
    // The review table: one row per HR person, with the outcome and what is missing.
    const zedRow = preview.body.rows.find((r: { hr_id: string }) => r.hr_id === 'bamboohr:6');
    expect(zedRow).toEqual(expect.objectContaining({ action: 'problem', missing: ['job_role'], email: e('zed') }));
    expect(preview.body.rows.find((r: { hr_id: string }) => r.hr_id === 'bamboohr:1')).toEqual(expect.objectContaining({ action: 'unchanged', name: 'Asha Rao' }));
    expect(preview.body.job_roles).toEqual(expect.arrayContaining(['Engineer']));
    // A job role given in the table makes Zed importable; another organization's department is refused.
    const fixed = await S.adminAgent.post('/api/admin/integrations/hr/preview').send({ overrides: { 'bamboohr:6': { job_role: 'Analyst' } } }).expect(200);
    const zedFixed = fixed.body.rows.find((r: { hr_id: string }) => r.hr_id === 'bamboohr:6');
    expect(zedFixed.action).not.toBe('problem');
    expect(zedFixed).toEqual(expect.objectContaining({ given: ['job_role'], missing: [] }));
    expect(zedFixed.values.job_role).toBe('Analyst');
    await S.adminAgent.post('/api/admin/integrations/hr/preview').send({ overrides: { 'bamboohr:6': { department_id: ids.otherOrgLocation } } }).expect(422);

    const res = await S.adminAgent.post('/api/admin/integrations/hr/import').send({ deactivate_user_ids: [], overrides: { 'bamboohr:1': { job_role: 'Lead Engineer' } } }).expect(200);
    expect(res.body.summary).toEqual(expect.objectContaining({ leavers: 1, deactivated: 0, leavers_kept: 1, given_by_hand: 1 }));
    // What the admin gave is written and locked, so later imports keep it.
    const [ashaNow] = await dbQuery('SELECT job_role, hris_locked_fields FROM users WHERE email = $1', [e('asha')]);
    expect(ashaNow.job_role).toBe('Lead Engineer');
    expect(ashaNow.hris_locked_fields).toEqual(expect.arrayContaining(['job_role']));
    const rows = await dbQuery('SELECT email, is_active, job_level_id FROM users WHERE email IN ($1, $2)', [e('kim'), e('asha')]);
    const by = Object.fromEntries(rows.map((r) => [r.email.split('@')[0], r]));
    expect(by.kim.is_active).toBe(1);
    expect(by.asha.job_level_id).toBeNull();
  });

  it('lists every HR system with its approved mapping, keeps only fields Spectra uses, and reads again when a new one is chosen', async () => {
    const ov = await S.adminAgent.get('/api/admin/integrations/hr').expect(200);
    const cat = Object.fromEntries(ov.body.catalogue.map((c: { id: string }) => [c.id, c]));
    expect(Object.keys(cat)).toEqual(['bamboohr', 'breathe', 'workable', 'zoho_people', 'factorialhr', 'bitrix24']);
    expect(cat.zoho_people).toEqual(expect.objectContaining({ status: 'ready_sample' }));
    const zohoRole = cat.zoho_people.mapping.find((m: { key: string }) => m.key === 'job_role');
    expect(zohoRole).toEqual(expect.objectContaining({ from: 'Designation', required: true }));
    expect(cat.bamboohr.mapping.find((m: { key: string }) => m.key === 'job_level')).toEqual(expect.objectContaining({ from: null, custom: true }));

    // A field nobody uses is listed by name, never kept with values; personal data is not even listed.
    hr.employees = hr.employees.map((x) => (x.id === '1' ? { ...x, costCentre: 'CC-7', mobilePhone: '+91 99999 00000' } : x));
    await S.adminAgent.post('/api/admin/integrations/hr/fetch').expect(202);
    await waitForRead(S.adminAgent);
    const m = await S.adminAgent.get('/api/admin/integrations/hr/matching').expect(200);
    const paths = m.body.catalogue.map((c: { path: string }) => c.path);
    expect(paths).toContain('costCentre');
    expect(paths).not.toContain('mobilePhone');
    const before = m.body.health.find((h: { key: string }) => h.key === 'employee_id');
    // Choosing it starts a fresh read so its values are kept; then the data check counts them.
    const chose = await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ fields: { employee_id: 'costCentre' } }).expect(200);
    expect(chose.body.reading).toBe(true);
    await waitForRead(S.adminAgent);
    const after = await S.adminAgent.get('/api/admin/integrations/hr/matching').expect(200);
    const id = after.body.health.find((h: { key: string }) => h.key === 'employee_id');
    expect(id).toEqual(expect.objectContaining({ from: 'costCentre', filled: 1 }));
    expect(before.from).not.toBe('costCentre');
    await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ fields: { employee_id: 'employeeNumber' } }).expect(200);
  });

  it('disconnects, leaving imported people as they are', async () => {
    await S.adminAgent.delete('/api/admin/integrations/hr').expect(200);
    const res = await S.adminAgent.get('/api/admin/integrations/hr').expect(200);
    expect(res.body.connection).toBeNull();
    const [n] = await dbQuery("SELECT count(*)::int AS n FROM users WHERE organization_id = $1 AND hub_id LIKE 'bamboohr:%'", [S.id]);
    expect(n.n).toBe(3);
  });
});
