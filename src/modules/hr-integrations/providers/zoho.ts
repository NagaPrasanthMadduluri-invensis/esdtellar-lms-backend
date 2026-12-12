/**
 * Zoho People (owner 2026-12-12: connect by API and by file).
 *
 * Auth: OAuth 2 with a refresh token. The admin creates a "Self Client" in the
 * Zoho API Console (scope ZOHOPEOPLE.forms.READ), and gives the client id,
 * client secret and refresh token; an access token is fetched per read and
 * never stored. Hosts follow the Zoho data centre (accounts.zoho.<dc>,
 * people.zoho.<dc>; Canada is zohocloud.ca). Employees come from the employee
 * form: GET /people/api/forms/employee/getRecords?sIndex=&limit= (200 a page,
 * 30 requests a minute). The answer is { response: { result: [ { "<record
 * id>": [ { ...fields } ] } ], status } }; the record id is the HR id, and
 * Reporting_To.ID points at the manager's record id.
 */
import { HrError } from './errors';
import { HrHttp } from './http';
import { flattenRecord, type HrProvider, type HrRecord } from './types';

const DATA_CENTRES: Record<string, { accounts: string; people: string; label: string }> = {
  com: { accounts: 'https://accounts.zoho.com', people: 'https://people.zoho.com', label: 'United States (zoho.com)' },
  in: { accounts: 'https://accounts.zoho.in', people: 'https://people.zoho.in', label: 'India (zoho.in)' },
  eu: { accounts: 'https://accounts.zoho.eu', people: 'https://people.zoho.eu', label: 'Europe (zoho.eu)' },
  'com.au': { accounts: 'https://accounts.zoho.com.au', people: 'https://people.zoho.com.au', label: 'Australia (zoho.com.au)' },
  jp: { accounts: 'https://accounts.zoho.jp', people: 'https://people.zoho.jp', label: 'Japan (zoho.jp)' },
  ca: { accounts: 'https://accounts.zohocloud.ca', people: 'https://people.zohocloud.ca', label: 'Canada (zohocloud.ca)' },
  sa: { accounts: 'https://accounts.zoho.sa', people: 'https://people.zoho.sa', label: 'Saudi Arabia (zoho.sa)' },
};
const PAGE = 200;
const MAX_PAGES = 250; // 50,000 people
/** Token clients per people client (the access token is fetched on first use). */
const TOKENS = new WeakMap<HrHttp, { accounts: HrHttp; headers: Record<string, string>; credentials: Record<string, string>; ready: boolean }>();

/** Zoho answers errors inside a 200: { response: { status: 1, errors: { code, message } } }. */
function zohoRows(data: unknown): { rows: { id: string; rec: Record<string, unknown> }[]; end: boolean } {
  const res = (data as { response?: { result?: unknown; status?: number; errors?: { code?: number; message?: string } } })?.response;
  if (!res) throw new HrError('BAD_RESPONSE', { provider: 'Zoho People' });
  if (res.status && res.status !== 0) {
    const code = Number(res.errors?.code);
    if (code === 7024 || code === 7011) return { rows: [], end: true }; // no (more) records
    if (code === 7218 || code === 7202 || code === 7221) throw new HrError('NO_ACCESS', { provider: 'Zoho People' });
    throw new HrError('BAD_RESPONSE', { provider: 'Zoho People' });
  }
  const result = Array.isArray(res.result) ? res.result : [];
  const rows: { id: string; rec: Record<string, unknown> }[] = [];
  for (const item of result) {
    if (!item || typeof item !== 'object') continue;
    for (const [id, v] of Object.entries(item as Record<string, unknown>)) {
      const rec = Array.isArray(v) ? v[0] : v;
      if (rec && typeof rec === 'object') rows.push({ id, rec: rec as Record<string, unknown> });
    }
  }
  return { rows, end: rows.length < PAGE };
}

async function ensureToken(http: HrHttp): Promise<void> {
  const t = TOKENS.get(http);
  if (!t || t.ready) return;
  const data = await t.accounts.request<{ access_token?: string; error?: string }>('oauth/v2/token', {
    method: 'POST',
    query: { refresh_token: t.credentials.refresh_token, client_id: t.credentials.client_id, client_secret: t.credentials.client_secret, grant_type: 'refresh_token' },
  });
  if (!data?.access_token) throw new HrError('INVALID_API_KEY', { provider: 'Zoho People' });
  t.headers.Authorization = `Zoho-oauthtoken ${data.access_token}`;
  t.ready = true;
}

export const zohoPeople: HrProvider = {
  id: 'zoho_people',
  name: 'Zoho People',
  fields: [
    {
      key: 'data_centre',
      label: 'Zoho region',
      secret: false,
      required: true,
      options: Object.entries(DATA_CENTRES).map(([value, d]) => ({ value, label: d.label })),
      help: 'Where your Zoho account lives: look at the address when you sign in to Zoho People (for example people.zoho.in is India).',
    },
    { key: 'client_id', label: 'Client ID', secret: false, required: true, help: 'In the Zoho API Console (api-console.zoho.<region>), add a Self Client and copy its Client ID.' },
    { key: 'client_secret', label: 'Client secret', secret: true, required: true, help: 'The Self Client\'s Client Secret.' },
    { key: 'refresh_token', label: 'Refresh token', secret: true, required: true, help: 'In the Self Client, generate a code with the scope ZOHOPEOPLE.forms.READ, then exchange it for a refresh token (Zoho shows how).' },
  ],

  normalise(input) {
    const errors: Record<string, string> = {};
    const dc = (input.data_centre ?? '').trim().toLowerCase();
    if (!DATA_CENTRES[dc]) errors.data_centre = 'Choose your Zoho region.';
    const clientId = (input.client_id ?? '').trim();
    const secret = (input.client_secret ?? '').trim();
    const refresh = (input.refresh_token ?? '').trim();
    if (!/^1000\.[A-Z0-9]{10,60}$/i.test(clientId)) errors.client_id = 'A Zoho Client ID starts with 1000. followed by letters and numbers.';
    if (!secret || secret.length > 200 || /\s/.test(secret)) errors.client_secret = 'Enter the client secret.';
    if (!refresh || refresh.length > 300 || /\s/.test(refresh)) errors.refresh_token = 'Enter the refresh token.';
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, value: { credentials: { client_secret: secret, refresh_token: refresh }, config: { data_centre: dc, client_id: clientId } } };
  },

  client(conn, base) {
    const dc = DATA_CENTRES[conn.config.data_centre] ?? DATA_CENTRES.com;
    const headers: Record<string, string> = {};
    const http = new HrHttp({
      provider: 'Zoho People',
      baseUrl: base ? `${base}/zoho/people` : `${dc.people}/people/api`,
      headers,
      minIntervalMs: 2100,
      classify: (status) => (status === 401 ? 'INVALID_API_KEY' : status === 403 ? 'NO_ACCESS' : undefined),
    });
    const accounts = new HrHttp({
      provider: 'Zoho People',
      baseUrl: base ? `${base}/zoho/accounts` : dc.accounts,
      headers: {},
      classify: (status) => (status === 400 || status === 401 ? 'INVALID_API_KEY' : undefined),
    });
    TOKENS.set(http, { accounts, headers, credentials: { ...conn.credentials, client_id: conn.config.client_id }, ready: false });
    return http;
  },

  async test(http) {
    await ensureToken(http);
    const data = await http.get<unknown>('forms/employee/getRecords', { sIndex: 1, limit: 1 });
    zohoRows(data);
    return { accountName: null, summary: 'Connected to Zoho People. Employee records can be read.' };
  },

  async employees(http) {
    await ensureToken(http);
    const out: HrRecord[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await http.get<unknown>('forms/employee/getRecords', { sIndex: page * PAGE + 1, limit: PAGE });
      const { rows, end } = zohoRows(data);
      for (const r of rows) out.push({ id: r.id, data: flattenRecord(r.rec) });
      if (end) break;
    }
    return out;
  },

  fromExport(data) {
    // The API answer ({ response: { result } }), or a plain list of records.
    if (Array.isArray(data)) {
      return data.filter((r) => r && typeof r === 'object').map((r, i) => {
        const rec = r as Record<string, unknown>;
        const id = String(rec.Zoho_ID ?? rec.EmployeeID ?? rec['Employee ID'] ?? `row-${i + 1}`);
        return { id, data: flattenRecord(rec) };
      });
    }
    return zohoRows(data).rows.map((r) => ({ id: r.id, data: flattenRecord(r.rec) }));
  },
  idKeys: ['Zoho_ID', 'Record ID', 'EmployeeID', 'Employee ID'],
  exportHelp: 'In Zoho People: Operations, then Data administration, then Export, choose the Employee form and export as CSV. A JSON answer of the Zoho People API works too.',

  template: {
    first_name: ['FirstName', 'First Name'],
    last_name: ['LastName', 'Last Name'],
    email: ['EmailID', 'Email ID', 'Email address'],
    employee_id: ['EmployeeID', 'Employee ID'],
    department: ['Department'],
    location: ['Work_location', 'Location', 'Work location'],
    job_level: [],
    job_role: ['Designation'],
    manager: ['Reporting_To.ID'],
    status: ['Employeestatus', 'Employee Status'],
  },
  statuses: {
    active: 'ACTIVE',
    'on notice': 'ACTIVE',
    'notice period': 'ACTIVE',
    'yet to join': 'PENDING',
    terminated: 'INACTIVE',
    resigned: 'INACTIVE',
    deceased: 'INACTIVE',
    inactive: 'INACTIVE',
    exit: 'INACTIVE',
  },
};
