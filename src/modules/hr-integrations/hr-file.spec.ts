import { analyse, catalogue, fieldMatches, withoutSensitive } from './hr-mapping';
import { HrFileError, parseCsv, readExport } from './hr-file';
import { HR_PROVIDERS } from './providers';
import { bitrix24, cleanWebhook } from './providers/bitrix24';
import { factorial } from './providers/factorial';
import { zohoPeople } from './providers/zoho';

/*
 * Fixtures copy the FIELD NAMES of real answers from each HR system (the
 * owner's samples, 2026-12-12) with made-up values, plus custom fields a
 * company might add (Grade, Level, Cost centre).
 */
const zohoAnswer = {
  response: {
    result: [
      { '519000000101': [{ FirstName: 'Asha', LastName: 'Rao', EmailID: 'asha@zylker.test', EmployeeID: 'ZY01', Department: 'Engineering', Designation: 'Engineer', Work_location: 'Chennai', Employeestatus: 'Active', 'Reporting_To.ID': '519000000102', Grade: 'L2', Date_of_birth: '01-Jan-1990', Gender: 'Female', Mobile: '9999999999', Present_Address: { childValues: { CITY: 'Chennai' } } }] },
      { '519000000102': [{ FirstName: 'Bala', LastName: 'K', EmailID: 'bala@zylker.test', EmployeeID: 'ZY02', Department: 'Engg Ops', Designation: 'Manager', Work_location: 'Chennai', Employeestatus: 'Terminated', Grade: 'L4' }] },
    ],
    status: 0,
  },
};
const factorialAnswer = { data: [{ id: 101, first_name: 'Vida', last_name: 'S', full_name: 'Vida S', email: 'vida@factorial.test', active: true, location_id: 7, Level: 'Senior' }], meta: { has_next_page: false, total: 1 } };
const bitrixAnswer = { result: [{ ID: '1', NAME: 'Som', LAST_NAME: 'Y', EMAIL: 'som@bitrix.test', ACTIVE: true, WORK_POSITION: 'Admin', UF_DEPARTMENT: [1], PERSONAL_BIRTHDAY: '1990-01-01', PERSONAL_GENDER: 'M' }], total: 1 };

describe('reading an uploaded HR export', () => {
  it('reads each system\'s own JSON answer, with the HR id each system uses', () => {
    const z = readExport(zohoPeople, 'zoho.json', JSON.stringify(zohoAnswer));
    expect(z.map((r) => r.id)).toEqual(['519000000101', '519000000102']);
    expect(z[0].data).toEqual(expect.objectContaining({ Designation: 'Engineer', Grade: 'L2', 'Reporting_To.ID': '519000000102' }));
    expect(readExport(factorial, 'f.json', JSON.stringify(factorialAnswer))[0].id).toBe('101');
    expect(readExport(bitrix24, 'b.json', JSON.stringify(bitrixAnswer))[0].data).toEqual(expect.objectContaining({ NAME: 'Som', WORK_POSITION: 'Admin' }));
    for (const p of Object.values(HR_PROVIDERS)) expect(p.exportHelp.length).toBeGreaterThan(20);
  });

  it('reads CSV: comma, semicolon or tab, quotes, a byte-order mark, Windows line ends', () => {
    expect(parseCsv('﻿First Name,Last Name,Email\r\n"Rao, Asha","O""Neil",a@x.test\r\n')).toEqual([{ 'First Name': 'Rao, Asha', 'Last Name': 'O"Neil', Email: 'a@x.test' }]);
    expect(parseCsv('a;b\n1;2\n')).toEqual([{ a: '1', b: '2' }]);
    expect(parseCsv('a\tb\n1\t2')).toEqual([{ a: '1', b: '2' }]);
    // The HR id from the system's id column, else the work email.
    const csv = readExport(zohoPeople, 'export.csv', 'Employee ID,First Name,Last Name,Email ID,Designation,Grade\nZY9,Ravi,M,ravi@zylker.test,Analyst,L1\n');
    expect(csv[0]).toEqual({ id: 'ZY9', data: expect.objectContaining({ 'First Name': 'Ravi', Designation: 'Analyst', Grade: 'L1' }) });
    expect(readExport(factorial, 'x.csv', 'First name,Email\nA,a@b.test\n')[0].id).toBe('a@b.test');
  });

  it('refuses files it cannot use, saying why', () => {
    const msg = (f: () => unknown) => { try { f(); return ''; } catch (e) { expect(e).toBeInstanceOf(HrFileError); return (e as Error).message; } };
    expect(msg(() => readExport(zohoPeople, 'z.json', '{not json'))).toContain('not valid JSON');
    expect(msg(() => readExport(factorial, 'f.json', '{"contacts": []}'))).toContain("doesn't look like a Factorial HR export");
    expect(msg(() => readExport(bitrix24, 'b.csv', 'ID,NAME\n'))).toContain('at least one employee');
    expect(msg(() => readExport(bitrix24, 'b.csv', 'ID,NAME\n1,A\n1,B\n'))).toContain('share the id "1"');
  });

  it('a Zoho export: personal data dropped, the approved mapping applied, the custom Grade left to match', () => {
    const records = withoutSensitive(readExport(zohoPeople, 'zoho.json', JSON.stringify(zohoAnswer)));
    const paths = catalogue(records).map((c) => c.path);
    for (const p of ['Date_of_birth', 'Gender', 'Mobile', 'Present_Address.childValues.CITY']) expect(paths).not.toContain(p);
    const fields = Object.fromEntries(fieldMatches(zohoPeople, new Set(paths), {}).map((f) => [f.key, f.from]));
    expect(fields).toEqual(expect.objectContaining({ first_name: 'FirstName', email: 'EmailID', job_role: 'Designation', department: 'Department', location: 'Work_location', manager: 'Reporting_To.ID', status: 'Employeestatus', job_level: null }));
    expect(paths).toContain('Grade'); // the company's own field, offered for job level
    const a = analyse({ provider: zohoPeople, records, fields: fieldMatches(zohoPeople, new Set(paths), {}), values: {}, lists: { department: [{ id: 1, name: 'Engineering' }], location: [{ id: 2, name: 'Chennai' }], job_level: [] } });
    expect(a.values.status).toEqual([expect.objectContaining({ value: 'Active', match: 'ACTIVE' }), expect.objectContaining({ value: 'Terminated', match: 'INACTIVE' })]);
  });
});

describe('connect details for the new systems', () => {
  it('Zoho: region, a Self Client id, secret and refresh token', () => {
    expect(zohoPeople.normalise({ data_centre: 'in', client_id: '1000.ABCDEFGHIJKL', client_secret: 's3cr3t', refresh_token: '1000.abc.def' })).toEqual({
      ok: true, value: { credentials: { client_secret: 's3cr3t', refresh_token: '1000.abc.def' }, config: { data_centre: 'in', client_id: '1000.ABCDEFGHIJKL' } },
    });
    const bad = zohoPeople.normalise({ data_centre: 'mars', client_id: 'x', client_secret: '', refresh_token: '' });
    expect(bad.ok).toBe(false);
  });

  it('Bitrix24: only a Bitrix24 cloud webhook address, tidied', () => {
    expect(cleanWebhook('https://acme.bitrix24.com/rest/1/abcd1234efgh/')).toBe('https://acme.bitrix24.com/rest/1/abcd1234efgh');
    expect(cleanWebhook('https://acme.bitrix24.in/rest/12/abcd1234efgh/user.get.json')).toBe('https://acme.bitrix24.in/rest/12/abcd1234efgh');
    for (const bad of ['http://acme.bitrix24.com/rest/1/abcd1234efgh/', 'https://evil.com/rest/1/abcd1234efgh/', 'https://acme.bitrix24.com.evil.io/rest/1/abcd1234efgh/', 'https://u:p@acme.bitrix24.com/rest/1/abcd1234efgh/', 'not a url']) {
      expect([bad, cleanWebhook(bad)]).toEqual([bad, null]);
    }
  });

  it('Factorial: an API key', () => {
    expect(factorial.normalise({ api_key: 'eyJhbGciOi.abc.def' })).toEqual({ ok: true, value: { credentials: { api_key: 'eyJhbGciOi.abc.def' }, config: {} } });
    expect(factorial.normalise({ api_key: '' }).ok).toBe(false);
  });
});
