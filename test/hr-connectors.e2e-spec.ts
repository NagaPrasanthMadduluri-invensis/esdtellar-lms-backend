/**
 * HR import: Zoho People, Factorial HR and Bitrix24 by API, and every HR
 * system by file upload (owner 2026-12-12). Fake servers answer in each
 * system's documented shape (fixtures copy real field NAMES, made-up values).
 */
import { createServer, type Server } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createTestApp } from './app';
import { dbQuery, fixtures, signIn, uniq, type Agent } from './helpers';
import { provisionOrg, type ThrowawayOrg } from './support/1';

const WEBHOOK = 'https://acme.bitrix24.com/rest/1/abcd1234efgh/';
const ZOHO = { data_centre: 'in', client_id: '1000.ABCDEFGHIJKL', client_secret: 'zoho-secret-xyz', refresh_token: 'good-refresh-token' };
let domain = '';
const e = (local: string) => `${local}@${domain}`;

function startFakeHr(): Promise<Server> {
  const port = Number(new URL(process.env.HR_TEST_BASE_URL as string).port);
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    // Zoho: token, then records (errors come inside a 200, like Zoho).
    if (p === '/zoho/accounts/oauth/v2/token' && req.method === 'POST') {
      return url.searchParams.get('refresh_token') === ZOHO.refresh_token && url.searchParams.get('client_secret') === ZOHO.client_secret
        ? send(200, { access_token: 'zoho-access', expires_in: 3600 }) : send(200, { error: 'invalid_code' });
    }
    if (p === '/zoho/people/forms/employee/getRecords') {
      if (req.headers.authorization !== 'Zoho-oauthtoken zoho-access') return send(401, {});
      if (url.searchParams.get('sIndex') !== '1') return send(200, { response: { status: 1, errors: { code: 7024, message: 'No records' } } });
      return send(200, { response: { status: 0, result: [
        { '5190001': [{ FirstName: 'Zara', LastName: 'One', EmailID: e('zara'), EmployeeID: 'Z1', Department: 'Engineering', Designation: 'Engineer', Work_location: 'Pune', Employeestatus: 'Active', Grade: 'L2', Date_of_birth: '01-Jan-1990', Gender: 'Female', Mobile: '99999' }] },
        { '5190002': [{ FirstName: 'Zed', LastName: 'Two', EmailID: e('zed'), EmployeeID: 'Z2', Department: 'Engineering', Designation: 'Lead', Work_location: 'Pune', Employeestatus: 'Terminated', 'Reporting_To.ID': '5190001' }] },
      ] } });
    }
    // Factorial: x-api-key, cursor pages, separate lists.
    if (p.startsWith('/factorial/')) {
      if (req.headers['x-api-key'] !== 'fact-key') return send(401, { error: 'unauthorized' });
      if (p === '/factorial/employees/employees') {
        return url.searchParams.get('after_id') === 'c1'
          ? send(200, { data: [{ id: 102, first_name: 'Cora', last_name: 'B', email: e('cora'), active: true, location_id: 7 }], meta: { has_next_page: false } })
          : send(200, { data: [{ id: 101, first_name: 'Vida', last_name: 'S', email: e('vida'), active: true, location_id: 7, Level: 'Senior' }], meta: { has_next_page: url.searchParams.get('limit') !== '1', end_cursor: 'c1' } });
      }
      if (p === '/factorial/locations/locations') return send(200, { data: [{ id: 7, name: 'Pune' }], meta: { has_next_page: false } });
      if (p === '/factorial/teams/teams') return send(200, { data: [{ id: 1, name: 'Engineering', employee_ids: [101, 102] }], meta: { has_next_page: false } });
    }
    // Bitrix24: webhook path, pages of 50 by `next`, departments.
    if (p.startsWith('/bitrix/rest/1/abcd1234efgh/')) {
      const method = p.slice('/bitrix/rest/1/abcd1234efgh/'.length);
      if (method === 'user.get.json') {
        return url.searchParams.get('start') === '50'
          ? send(200, { result: [{ ID: '2', NAME: 'Bo', LAST_NAME: 'Two', EMAIL: e('bo'), ACTIVE: false, WORK_POSITION: 'Sales', UF_DEPARTMENT: [1] }], total: 2 })
          : send(200, { result: [{ ID: '1', NAME: 'Ana', LAST_NAME: 'One', EMAIL: e('ana'), ACTIVE: true, WORK_POSITION: 'Engineer', UF_DEPARTMENT: [1], PERSONAL_BIRTHDAY: '1990-01-01' }], next: 50, total: 2 });
      }
      if (method === 'department.get.json') return send(200, { result: [{ ID: '1', NAME: 'Engineering' }] });
    }
    if (p.startsWith('/bitrix/')) return send(401, { error: 'INVALID_CREDENTIALS' });
    send(404, {});
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)));
}

describe('HR import: more HR systems by API, every HR system by file (2026-12-12)', () => {
  const fx = fixtures();
  let app: NestExpressApplication;
  let fake: Server;
  let S: ThrowawayOrg;

  async function waitForRead(agent: Agent) {
    for (let i = 0; i < 100; i++) {
      const r = await agent.get('/api/admin/integrations/hr').expect(200);
      if (r.body.connection?.fetch.state !== 'running') return r.body.connection;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error('the HR read did not finish');
  }
  const matching = async () => (await S.adminAgent.get('/api/admin/integrations/hr/matching').expect(200)).body;
  const from = (m: { fields: { key: string; from: string | null }[] }, key: string) => m.fields.find((f) => f.key === key)?.from ?? null;
  const disconnect = () => S.adminAgent.delete('/api/admin/integrations/hr').expect(200);

  beforeAll(async () => {
    fake = await startFakeHr();
    app = await createTestApp();
    const sa = await signIn(app, fx.platform.admin);
    S = await provisionOrg(app, sa, { seatLimit: 50 });
    domain = `${uniq('hrc').toLowerCase()}.e2e.test`;
    await dbQuery("INSERT INTO organization_departments (organization_id, name) VALUES ($1, 'Engineering') ON CONFLICT (organization_id, lower(name)) DO UPDATE SET is_active = 1", [S.id]);
    await dbQuery("INSERT INTO organization_locations (organization_id, name) VALUES ($1, 'Pune') ON CONFLICT (organization_id, lower(name)) DO UPDATE SET is_active = 1", [S.id]);
  });
  afterAll(async () => {
    await app.close();
    await new Promise((r) => fake.close(r));
  });

  it('lists six HR systems, three proven live and three tested with sample data, each with how to export', async () => {
    const ov = await S.adminAgent.get('/api/admin/integrations/hr').expect(200);
    expect(ov.body.catalogue.map((c: { id: string; status: string }) => `${c.id}:${c.status}`)).toEqual([
      'bamboohr:ready', 'breathe:ready', 'workable:ready', 'zoho_people:ready_sample', 'factorialhr:ready_sample', 'bitrix24:ready_sample',
    ]);
    for (const c of ov.body.catalogue) expect(c.export_help.length).toBeGreaterThan(20);
    expect(ov.body.providers.find((p: { id: string }) => p.id === 'zoho_people').fields.map((f: { key: string }) => f.key)).toEqual(['data_centre', 'client_id', 'client_secret', 'refresh_token']);
  });

  it('Zoho People by API: a refresh token, the approved mapping, personal data never read, its secrets never logged', async () => {
    const bad = await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'zoho_people', values: { ...ZOHO, refresh_token: 'wrong' } }).expect(422);
    expect(bad.body.code).toBe('HR_INVALID_API_KEY');
    const ok = await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'zoho_people', values: ZOHO }).expect(200);
    expect(ok.body.connection).toEqual(expect.objectContaining({ provider: 'zoho_people', source: 'api', key_last4: '-xyz' }));
    expect(JSON.stringify(ok.body)).not.toContain(ZOHO.client_secret);
    const conn = await waitForRead(S.adminAgent);
    expect(conn.staged.count).toBe(2);
    const m = await matching();
    expect([from(m, 'job_role'), from(m, 'department'), from(m, 'location'), from(m, 'status'), from(m, 'manager')]).toEqual(['Designation', 'Department', 'Work_location', 'Employeestatus', 'Reporting_To.ID']);
    const paths = m.catalogue.map((c: { path: string }) => c.path);
    expect(paths).toEqual(expect.arrayContaining(['Grade']));
    for (const pii of ['Date_of_birth', 'Gender', 'Mobile']) expect(paths).not.toContain(pii);
    expect(m.values.status).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'Terminated', match: 'INACTIVE' })]));
    await new Promise((r) => setTimeout(r, 200));
    const audit = await dbQuery("SELECT summary::text AS s FROM audit_log WHERE organization_id = $1 AND path = '/api/admin/integrations/hr' AND method = 'PUT'", [S.id]);
    for (const a of audit) { expect(a.s).not.toContain(ZOHO.client_secret); expect(a.s).not.toContain(ZOHO.refresh_token); }
    await disconnect();
  });

  it('Factorial HR by API: cursor pages, teams and locations joined in', async () => {
    await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'factorialhr', values: { api_key: 'wrong' } }).expect(422);
    await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'factorialhr', values: { api_key: 'fact-key' } }).expect(200);
    expect((await waitForRead(S.adminAgent)).staged.count).toBe(2);
    const m = await matching();
    expect([from(m, 'department'), from(m, 'location'), from(m, 'status')]).toEqual(['team.name', 'location.name', 'active']);
    expect(m.values.department).toEqual([expect.objectContaining({ value: 'Engineering', count: 2, origin: 'auto' })]);
    await disconnect();
  });

  it('Bitrix24 by API: only a Bitrix24 webhook, pages by next, department names joined in, the webhook never logged', async () => {
    const bad = await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'bitrix24', values: { webhook_url: 'https://evil.example/rest/1/abcd1234efgh/' } }).expect(422);
    expect(bad.body.errors.webhook_url).toBeDefined();
    await S.adminAgent.put('/api/admin/integrations/hr').send({ provider: 'bitrix24', values: { webhook_url: WEBHOOK } }).expect(200);
    expect((await waitForRead(S.adminAgent)).staged.count).toBe(2);
    const m = await matching();
    expect([from(m, 'job_role'), from(m, 'department'), from(m, 'status')]).toEqual(['WORK_POSITION', 'department_name', 'ACTIVE']);
    expect(m.values.status).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'true', match: 'ACTIVE' }), expect.objectContaining({ value: 'false', match: 'INACTIVE' })]));
    await new Promise((r) => setTimeout(r, 200));
    const audit = await dbQuery("SELECT summary::text AS s FROM audit_log WHERE organization_id = $1 AND path = '/api/admin/integrations/hr' AND method = 'PUT'", [S.id]);
    for (const a of audit) expect(a.s).not.toContain('abcd1234efgh');
    await disconnect();
  });

  it('every system by file: a JSON export or a CSV, read like an API read; reading again means a newer file', async () => {
    // A BambooHR JSON export with a custom field.
    const bamboo = { employees: [
      { id: '11', firstName: 'Una', lastName: 'File', workEmail: e('una'), department: 'Engineering', location: 'Pune', jobTitle: 'Engineer', status: 'Active', customGrade: 'G3', mobilePhone: '+91 99999' },
      { id: '12', firstName: 'Vik', lastName: 'File', workEmail: e('vik'), department: 'Engineering', location: 'Pune', jobTitle: 'Analyst', status: 'Active', customGrade: 'G2' },
    ] };
    const up = await S.adminAgent.post('/api/admin/integrations/hr/upload').send({ provider: 'bamboohr', file_name: 'bamboo-export.json', content: JSON.stringify(bamboo) }).expect(202);
    expect(up.body.connection).toEqual(expect.objectContaining({ provider: 'bamboohr', source: 'file', file_name: 'bamboo-export.json', key_last4: '' }));
    const conn = await waitForRead(S.adminAgent);
    expect(conn.staged.count).toBe(2);
    const m = await matching();
    expect(from(m, 'job_role')).toBe('jobTitle');
    expect(m.catalogue.map((c: { path: string }) => c.path)).not.toContain('mobilePhone');
    // No key to read with: a newer file instead.
    const again = await S.adminAgent.post('/api/admin/integrations/hr/fetch').expect(409);
    expect(again.body.code).toBe('HR_FILE_SOURCE');
    // Preview and import work as for an API read.
    const preview = await S.adminAgent.post('/api/admin/integrations/hr/preview').send({}).expect(200);
    expect(preview.body.rows.map((r: { action: string }) => r.action)).toEqual(['create', 'create']);
    const imported = await S.adminAgent.post('/api/admin/integrations/hr/import').send({ deactivate_user_ids: [] }).expect(200);
    expect(imported.body.summary.created).toBe(2);
    const [una] = await dbQuery('SELECT hub_id, job_role FROM users WHERE email = $1', [e('una')]);
    expect(una).toEqual({ hub_id: 'bamboohr:11', job_role: 'Engineer' });
    // Another system while one is connected is refused; after disconnecting, a Zoho CSV is accepted.
    await S.adminAgent.post('/api/admin/integrations/hr/upload').send({ provider: 'zoho_people', file_name: 'z.csv', content: 'Employee ID,First Name\nZ1,A\n' }).expect(409);
    await disconnect();
    const csv = 'Employee ID,First Name,Last Name,Email ID,Designation,Department,Work location,Employee Status,Grade\nZC1,Cara,Csv,' + e('cara') + ',Engineer,Engineering,Pune,Active,L2\n';
    await S.adminAgent.post('/api/admin/integrations/hr/upload').send({ provider: 'zoho_people', file_name: 'zoho.csv', content: csv }).expect(202);
    expect((await waitForRead(S.adminAgent)).staged.count).toBe(1);
    const zm = await matching();
    expect([from(zm, 'first_name'), from(zm, 'job_role'), from(zm, 'location')]).toEqual(['First Name', 'Designation', 'Work location']);
    // A field whose values were not kept: upload the file again (no key to read with).
    const pick = await S.adminAgent.put('/api/admin/integrations/hr/matching').send({ fields: { employee_id: 'Grade' } }).expect(200);
    expect(pick.body.needs_upload || zm.fields.find((f: { key: string }) => f.key === 'employee_id')?.from === 'Grade').toBeTruthy();
    await disconnect();
  });

  it('refuses files it cannot use, saying why; large files are capped', async () => {
    const notJson = await S.adminAgent.post('/api/admin/integrations/hr/upload').send({ provider: 'factorialhr', file_name: 'f.json', content: '{oops' }).expect(422);
    expect(notJson.body).toEqual(expect.objectContaining({ code: 'HR_BAD_FILE' }));
    expect(notJson.body.message).toContain('not valid JSON');
    const wrong = await S.adminAgent.post('/api/admin/integrations/hr/upload').send({ provider: 'bitrix24', file_name: 'contacts.json', content: '{"contacts":[{"email":"x@y.z"}]}' }).expect(422);
    expect(wrong.body.message).toContain("doesn't look like a Bitrix24 export");
    await S.adminAgent.post('/api/admin/integrations/hr/upload').send({ provider: 'bitrix24', file_name: 'big.csv', content: 'x'.repeat(4_000_001) }).expect(400);
    const ov = await S.adminAgent.get('/api/admin/integrations/hr').expect(200);
    expect(ov.body.connection).toBeNull();
  });
});
