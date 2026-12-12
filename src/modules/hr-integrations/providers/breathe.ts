/**
 * Breathe HR. Ported from the HRIS Hub connector (hris-hub
 * src/lib/connectors/breathe.ts).
 * Auth: X-API-KEY header. Hosts: production https://api.breathehr.com/v1,
 * sandbox https://api.sandbox.breathehr.info/v1 (the key decides which).
 * Pages of 100 (page / per_page); no change feed.
 *
 * The Hub's free-form "API address" setting is NOT offered: a customer-typed
 * host would let anyone point this server at any address.
 */
import { HrError } from './errors';
import { HrHttp } from './http';
import { flattenRecord, listIn, type HrProvider, type HrRecord, recordsFrom } from './types';

const HOSTS = { production: 'https://api.breathehr.com/v1', sandbox: 'https://api.sandbox.breathehr.info/v1' } as const;
const PER_PAGE = 100;
/** A runaway guard: 500 pages x 100 = 50,000 people. */
const MAX_PAGES = 500;

export const breathe: HrProvider = {
  id: 'breathe',
  name: 'Breathe HR',
  fields: [
    {
      key: 'environment',
      label: 'Account type',
      secret: false,
      required: true,
      options: [
        { value: 'production', label: 'Live account' },
        { value: 'sandbox', label: 'Sandbox (test) account' },
      ],
      help: 'Live for your real Breathe account. Sandbox only if Breathe gave you a test account; sandbox keys do not work on a live account.',
    },
    {
      key: 'api_key',
      label: 'API key',
      secret: true,
      required: true,
      help: 'In Breathe: Configure, then Settings, then API Setup. Enable the API and copy the key.',
    },
  ],

  normalise(input) {
    const errors: Record<string, string> = {};
    const environment = (input.environment ?? 'production').trim().toLowerCase();
    if (environment !== 'production' && environment !== 'sandbox') errors.environment = 'Choose Live account or Sandbox.';
    const apiKey = (input.api_key ?? '').trim();
    if (!apiKey) errors.api_key = 'Enter the API key.';
    else if (apiKey.length > 200 || /\s/.test(apiKey)) errors.api_key = 'This does not look like a Breathe API key.';
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, value: { credentials: { api_key: apiKey }, config: { environment } } };
  },

  client(conn, base) {
    const env = conn.config.environment === 'sandbox' ? 'sandbox' : 'production';
    return new HrHttp({
      provider: 'Breathe HR',
      baseUrl: base ? `${base}/breathe/${env}/v1` : HOSTS[env],
      headers: { 'X-API-KEY': conn.credentials.api_key },
      minIntervalMs: 250,
    });
  },

  async test(http) {
    const data = await http.get<{ employees?: unknown[] }>('employees', { page: 1, per_page: 1 });
    if (!data || !Array.isArray(data.employees)) throw new HrError('BAD_RESPONSE', { provider: 'Breathe HR' });
    let company: string | null = null;
    try {
      const acc = await http.get<{ account?: { name?: string } }>('account');
      company = acc?.account?.name?.trim() || null;
    } catch {
      /* /account is optional */
    }
    return {
      accountName: company,
      summary: `Connected to Breathe HR${company ? ` (${company})` : ''}. Employee data can be read.`,
    };
  },

  async employees(http) {
    const out: HrRecord[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await http.get<unknown>('employees', { page, per_page: PER_PAGE });
      const rows = listIn(data, 'employees', 'Breathe HR');
      for (const r of rows) out.push({ id: String(r.id), data: flattenRecord(r) });
      if (rows.length < PER_PAGE) break;
    }
    return out;
  },

  fromExport(data) {
    return recordsFrom(listIn(data, 'employees', 'Breathe HR'), this.idKeys);
  },
  idKeys: ['id', 'employee_ref', 'ref', 'Employee ref'],
  exportHelp: 'In Breathe: Reports, then Employee report, then Export as CSV. A JSON answer of the Breathe API works too.',

  template: {
    first_name: ['first_name'],
    last_name: ['last_name'],
    email: ['email'],
    employee_id: ['employee_ref', 'ref'],
    department: ['department.name'],
    location: ['location.name'],
    job_level: [],
    job_role: ['job_title'],
    manager: ['line_manager.id'],
    status: ['status'],
  },
  statuses: {
    'current employee': 'ACTIVE',
    current: 'ACTIVE',
    'on leave': 'LEAVE',
    'new starter': 'PENDING',
    'future starter': 'PENDING',
    'ex-employee': 'INACTIVE',
    'former employee': 'INACTIVE',
  },
};
