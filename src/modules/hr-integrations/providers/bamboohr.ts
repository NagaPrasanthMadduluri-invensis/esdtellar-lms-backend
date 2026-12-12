/**
 * BambooHR. Ported from the HRIS Hub connector (hris-hub
 * src/lib/connectors/bamboohr.ts).
 * Auth: HTTP Basic, the API key as user name and "x" as password.
 * Base: https://api.bamboohr.com/api/gateway.php/{subdomain}/v1
 * Employees: one custom report with every field (/meta/fields), in chunks of
 * 150 fields, including people who have left (onlyCurrent=false).
 */
import { HrError } from './errors';
import { HrHttp } from './http';
import { cleanSubdomain, flattenRecord, listIn, type HrProvider, type HrRecord, recordsFrom } from './types';

interface MetaField {
  id: string | number;
  name: string;
  type: string;
  alias?: string;
}

/** Large, binary or table-only fields break custom reports. */
const SKIP_TYPES = new Set(['table', 'file', 'image']);

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

export const bamboohr: HrProvider = {
  id: 'bamboohr',
  name: 'BambooHR',
  fields: [
    {
      key: 'subdomain',
      label: 'Company subdomain',
      secret: false,
      required: true,
      placeholder: 'acme',
      help: 'Sign in to BambooHR and look at the address bar: for https://acme.bamboohr.com the subdomain is "acme".',
    },
    {
      key: 'api_key',
      label: 'API key',
      secret: true,
      required: true,
      help: 'In BambooHR select your photo (top right), then API Keys, then Add New Key. The key sees what its user sees, so create it as an admin.',
    },
  ],

  normalise(input) {
    const errors: Record<string, string> = {};
    const subdomain = cleanSubdomain(input.subdomain, 'bamboohr.com');
    if (!subdomain) errors.subdomain = 'Enter the part before ".bamboohr.com", for example "acme".';
    const apiKey = (input.api_key ?? '').trim();
    if (!apiKey) errors.api_key = 'Enter the API key.';
    else if (apiKey.length > 200 || /\s/.test(apiKey)) errors.api_key = 'This does not look like a BambooHR API key.';
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, value: { credentials: { api_key: apiKey }, config: { subdomain: subdomain! } } };
  },

  client(conn, base) {
    const sub = conn.config.subdomain;
    const root = base ? `${base}/bamboohr` : 'https://api.bamboohr.com';
    return new HrHttp({
      provider: 'BambooHR',
      baseUrl: `${root}/api/gateway.php/${encodeURIComponent(sub)}/v1`,
      headers: { Authorization: `Basic ${Buffer.from(`${conn.credentials.api_key}:x`).toString('base64')}` },
      minIntervalMs: 200,
      params: { subdomain: sub, domain: 'bamboohr.com' },
      classify: (status) => (status === 404 ? 'WRONG_SUBDOMAIN' : status === 401 ? 'INVALID_API_KEY' : undefined),
    });
  },

  async test(http, conn) {
    const meta = await http.get<MetaField[]>('meta/fields');
    if (!Array.isArray(meta)) throw new HrError('WRONG_SUBDOMAIN', { provider: 'BambooHR', subdomain: conn.config.subdomain, domain: 'bamboohr.com' });
    let count: number | undefined;
    try {
      const dir = await http.get<{ employees?: unknown[] }>('employees/directory');
      count = dir?.employees?.length;
    } catch {
      /* the directory can be switched off by a company setting: not fatal */
    }
    return {
      accountName: conn.config.subdomain,
      summary: `Connected to BambooHR company "${conn.config.subdomain}"${count !== undefined ? `: ${count} employee${count === 1 ? '' : 's'} in the directory` : ''}.`,
    };
  },

  async employees(http) {
    const meta = await http.get<MetaField[]>('meta/fields');
    const ids = (meta ?? []).filter((f) => !SKIP_TYPES.has(f.type)).map((f) => f.alias || String(f.id));
    const fields = Array.from(new Set(['id', ...ids]));
    const merged: Record<string, Record<string, unknown>> = {};
    for (const part of chunk(fields, 150)) {
      const data = await http.request<unknown>('reports/custom', {
        method: 'POST',
        query: { format: 'JSON', onlyCurrent: 'false' },
        body: { title: 'Spectra LMS import', fields: Array.from(new Set(['id', ...part])) },
      });
      for (const e of listIn(data, 'employees', 'BambooHR')) {
        const id = String(e.id);
        merged[id] = { ...(merged[id] ?? {}), ...e };
      }
    }
    return Object.entries(merged).map(([id, data]): HrRecord => ({ id, data: flattenRecord(data) }));
  },

  fromExport(data) {
    return recordsFrom(listIn(data, 'employees', 'BambooHR'), this.idKeys);
  },
  idKeys: ['id', 'employeeNumber', 'EEID', 'Employee #'],
  exportHelp: 'In BambooHR: Reports, then a custom report with the fields you want, then Export as CSV. A JSON answer of the BambooHR API works too.',

  template: {
    first_name: ['firstName'],
    last_name: ['lastName'],
    email: ['workEmail'],
    employee_id: ['employeeNumber'],
    department: ['department'],
    location: ['location'],
    job_level: [],
    job_role: ['jobTitle'],
    manager: ['supervisorEId'],
    status: ['status'],
  },
  statuses: { active: 'ACTIVE', inactive: 'INACTIVE' },
};
