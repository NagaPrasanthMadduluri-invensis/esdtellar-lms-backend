/**
 * HR sync from the HRIS Hub (0092, specs/hris-sync.md), against a FAKE Hub
 * served from this file on HRIS_HUB_URL (runtime-env.js). It speaks the
 * Hub's Unified API: Bearer key, ?company_id=, cursor pages, error envelope.
 */
import { createServer, type Server } from 'node:http';

import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, signIn, uniq, type Agent } from './helpers';
import { provisionOrg, type ThrowawayOrg } from './support/1';

const KEY = 'hrk_test_key_123456';
const COMPANY = 'acme-ltd';

type Rec = Record<string, unknown>;
const hub: { employees: Rec[]; departments: Rec[]; locations: Rec[] } = { employees: [], departments: [], locations: [] };

function startFakeHub(): Promise<Server> {
  const port = Number(new URL(process.env.HRIS_HUB_URL as string).port);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { code: 'UNAUTHORIZED', message: 'Invalid API key' });
    const company = url.pathname.startsWith('/api/v1/companies/')
      ? decodeURIComponent(url.pathname.split('/').pop() as string)
      : url.searchParams.get('company_id');
    if (company !== COMPANY) return send(403, { code: 'SCOPE_DENIED', message: `This API key may not access company ${company}` });
    if (url.pathname.startsWith('/api/v1/companies/')) return send(200, { id: 'cmp1', name: 'Acme Ltd', slug: COMPANY });
    const kind = url.pathname.replace('/api/v1/', '') as keyof typeof hub;
    const list = hub[kind];
    if (!list) return send(404, { message: 'Not found' });
    // Two records per page, to prove the client follows `next`.
    const after = url.searchParams.get('cursor');
    const start = after ? list.findIndex((r) => r.id === after) + 1 : 0;
    const page = list.slice(start, start + 2);
    send(200, { results: page, next: start + 2 < list.length ? page[page.length - 1].id : null });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

describe('HR sync from the HRIS Hub (0092)', () => {
  const fx = fixtures();
  let app: NestExpressApplication;
  let sa: Agent;
  let adminA: Agent;
  let fakeHub: Server;
  let S: ThrowawayOrg;
  let emailDomain: string;

  beforeAll(async () => {
    fakeHub = await startFakeHub();
    app = await createTestApp();
    sa = await signIn(app, fx.platform.admin);
    adminA = await signIn(app, fx.A.admin);
    S = await provisionOrg(app, sa, { seatLimit: 3 });
    emailDomain = `${uniq('hr').toLowerCase()}.e2e.test`;
    const e = (local: string) => `${local}@${emailDomain}`;
    hub.departments = [{ id: 'dep-fin', name: 'Treasury' }, { id: 'dep-sales', name: 'Sales' }];
    hub.locations = [{ id: 'loc-pune', name: 'Pune' }];
    hub.employees = [
      { id: 'emp-boss', first_name: 'Bina', last_name: 'Boss', work_email: e('bina'), employment_status: 'ACTIVE', department_id: 'dep-fin', location_id: 'loc-pune', job_title: 'Head of Finance', employee_number: 'A-1' },
      { id: 'emp-ravi', first_name: 'Ravi', last_name: 'Rao', work_email: e('ravi'), employment_status: 'ACTIVE', department_id: 'dep-sales', manager_id: 'emp-boss', job_title: 'Account Exec', employee_number: 'A-2' },
      { id: 'emp-lea', first_name: 'Lea', last_name: 'Leave', work_email: e('lea'), employment_status: 'LEAVE', department_id: 'dep-sales', manager_id: 'emp-boss' },
      { id: 'emp-new', first_name: 'Nia', last_name: 'Pending', work_email: e('nia'), employment_status: 'PENDING' },
      { id: 'emp-x', first_name: 'Xan', last_name: 'Extra', work_email: e('xan'), employment_status: 'ACTIVE' },
      { id: 'emp-left', first_name: 'Old', last_name: 'Timer', work_email: e('old'), employment_status: 'INACTIVE' },
    ];
  });
  afterAll(async () => {
    await app.close();
    await new Promise((r) => fakeHub.close(r));
  });

  it('only the platform may read or connect; a wrong key or company is refused with the Hub\'s reason, and nothing is saved', async () => {
    await adminA.get(`/api/platform/organizations/${S.id}/hris`).expect(403);
    const empty = await sa.get(`/api/platform/organizations/${S.publicId}/hris`).expect(200);
    expect(empty.body).toEqual({ hub_configured: true, connection: null });

    const badKey = await sa.put(`/api/platform/organizations/${S.id}/hris`).send({ hub_company_id: COMPANY, api_key: 'hrk_wrong' }).expect(422);
    expect(badKey.body.message).toMatch(/rejected this API key/);
    const badCompany = await sa.put(`/api/platform/organizations/${S.id}/hris`).send({ hub_company_id: 'globex', api_key: KEY }).expect(422);
    expect(badCompany.body.message).toMatch(/may not access company globex/);
    await sa.put(`/api/platform/organizations/${S.id}/hris`).send({ hub_company_id: COMPANY }).expect(422);
    await sa.post(`/api/platform/organizations/${S.id}/hris/preview`).expect(404);
    await sa.get('/api/platform/organizations/999999/hris').expect(404);
  });

  it('connects, stores the key encrypted and shows only its last four characters', async () => {
    const res = await sa.put(`/api/platform/organizations/${S.id}/hris`).send({ hub_company_id: COMPANY, api_key: KEY }).expect(200);
    expect(res.body.connection).toEqual(expect.objectContaining({ hub_company_id: COMPANY, hub_company_name: 'Acme Ltd', api_key_last4: '3456' }));
    expect(JSON.stringify(res.body)).not.toContain(KEY);
    const [row] = await dbQuery('SELECT api_key_enc FROM organization_hris_connections WHERE organization_id = $1', [S.id]);
    expect(row.api_key_enc).not.toContain(KEY);
    // Changing only the company keeps the saved key.
    await sa.put(`/api/platform/organizations/${S.id}/hris`).send({ hub_company_id: COMPANY }).expect(200);
  });

  it('previews without writing: new people up to the seat limit, pending skipped, leavers ignored, new lists named', async () => {
    const before = await dbQuery('SELECT count(*)::int AS n FROM users WHERE organization_id = $1', [S.id]);
    const res = await sa.post(`/api/platform/organizations/${S.id}/hris/preview`).expect(200);
    expect(res.body.counts).toEqual(expect.objectContaining({ create: 3, skipped_pending: 1, no_seat: 1, leavers: 0 }));
    expect(res.body.plan.new_departments).toEqual(['Treasury']); // Sales is a seeded default: linked, not new
    expect(res.body.plan.new_locations).toEqual(['Pune']);
    const after = await dbQuery('SELECT count(*)::int AS n FROM users WHERE organization_id = $1', [S.id]);
    expect(after[0].n).toBe(before[0].n);
  });

  it('syncs: creates learners with HR ids, departments and locations by id, managers, and queues welcome emails', async () => {
    const res = await sa.post(`/api/platform/organizations/${S.publicId}/hris/sync`).expect(200);
    expect(res.body.summary).toEqual(expect.objectContaining({ created: 3, updated: 0, failed: 0, welcome_emails_queued: 3 }));

    const people = await dbQuery(
      `SELECT u.email, u.hub_id, u.role, u.department, u.department_id, d.hub_id AS dep_hub, u.location, l.hub_id AS loc_hub,
              u.job_role, u.employee_id, m.email AS manager
         FROM users u
         LEFT JOIN organization_departments d ON d.id = u.department_id
         LEFT JOIN organization_locations l ON l.id = u.location_id
         LEFT JOIN users m ON m.id = u.manager_id
        WHERE u.organization_id = $1 AND u.hub_id IS NOT NULL ORDER BY u.email`,
      [S.id],
    );
    const by = Object.fromEntries(people.map((p) => [p.hub_id, p]));
    expect(Object.keys(by).sort()).toEqual(['emp-boss', 'emp-lea', 'emp-ravi']);
    expect(by['emp-boss']).toEqual(expect.objectContaining({ role: 'learner', department: 'Treasury', dep_hub: 'dep-fin', location: 'Pune', loc_hub: 'loc-pune', job_role: 'Head of Finance', employee_id: 'A-1' }));
    expect(by['emp-ravi']).toEqual(expect.objectContaining({ department: 'Sales', dep_hub: 'dep-sales', manager: `bina@${emailDomain}` }));
    expect(by['emp-lea'].manager).toBe(`bina@${emailDomain}`);
    const [welcome] = await dbQuery("SELECT count(*)::int AS n FROM email_outbox WHERE organization_id = $1 AND type = 'welcome' AND to_email LIKE $2", [S.id, `%@${emailDomain}`]);
    expect(welcome.n).toBe(3);

    const status = await sa.get(`/api/platform/organizations/${S.id}/hris`).expect(200);
    expect(status.body.connection.last_synced_at).toBeTruthy();
    expect(status.body.connection.last_sync_summary).toEqual(expect.objectContaining({ created: 3 }));
  });

  it('an Admin\'s change is kept on the next sync; "Use HR value again" lets HR win; leavers are listed, never deactivated', async () => {
    const [ravi] = await dbQuery("SELECT id, email FROM users WHERE organization_id = $1 AND hub_id = 'emp-ravi'", [S.id]);
    await S.adminAgent.put(`/api/admin/users/${ravi.id}`).send({ first_name: 'Ravi', last_name: 'Rao', email: ravi.email, job_role: 'Team Lead', department: 'Sales' }).expect(200);
    const [locked] = await dbQuery('SELECT hris_locked_fields, manager_id FROM users WHERE id = $1', [ravi.id]);
    // job_role changed; the omitted manager cleared it, so manager is locked too.
    expect(locked.hris_locked_fields).toEqual(['job_role', 'manager']);

    const dir = await S.adminAgent.get('/api/admin/users/directory?search=Ravi').expect(200);
    const row = (dir.body.users ?? dir.body.rows ?? []).find((u: { id: number }) => u.id === ravi.id);
    expect(row).toEqual(expect.objectContaining({ from_hr: true, hris_locked_fields: ['job_role', 'manager'] }));

    // HR now says Ravi left nothing; Bina left the company.
    hub.employees = hub.employees.map((e) => (e.id === 'emp-boss' ? { ...e, employment_status: 'INACTIVE' } : e));
    const preview = await sa.post(`/api/platform/organizations/${S.id}/hris/preview`).expect(200);
    expect(preview.body.plan.leavers.map((p: { email: string }) => p.email)).toEqual([`bina@${emailDomain}`]);
    await sa.post(`/api/platform/organizations/${S.id}/hris/sync`).expect(200);
    const [after] = await dbQuery('SELECT job_role, manager_id FROM users WHERE id = $1', [ravi.id]);
    expect(after).toEqual({ job_role: 'Team Lead', manager_id: null });
    const [bina] = await dbQuery("SELECT is_active FROM users WHERE organization_id = $1 AND hub_id = 'emp-boss'", [S.id]);
    expect(bina.is_active).toBe(1);

    // Undo the lock: HR's job title comes back on the next sync.
    const cleared = await S.adminAgent.delete(`/api/admin/users/${ravi.id}/hris-locks/job_role`).expect(200);
    expect(cleared.body).toEqual({ hris_locked_fields: ['manager'] });
    await S.adminAgent.delete(`/api/admin/users/${ravi.id}/hris-locks/salary`).expect(422);
    await adminA.delete(`/api/admin/users/${ravi.id}/hris-locks/job_role`).expect(404);
    await sa.post(`/api/platform/organizations/${S.id}/hris/sync`).expect(200);
    const [back] = await dbQuery('SELECT job_role FROM users WHERE id = $1', [ravi.id]);
    expect(back.job_role).toBe('Account Exec');
  });

  it('disconnects', async () => {
    await sa.delete(`/api/platform/organizations/${S.id}/hris`).expect(200);
    const res = await sa.get(`/api/platform/organizations/${S.id}/hris`).expect(200);
    expect(res.body.connection).toBeNull();
  });
});
