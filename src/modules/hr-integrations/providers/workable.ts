/**
 * Workable (Workable HR). Ported from the HRIS Hub connector (hris-hub
 * src/lib/connectors/workable.ts).
 * API: https://{subdomain}.workable.com/spi/v3, `Authorization: Bearer <token>`.
 *  - Account tokens allow 10 requests per 10 seconds: paced at ~1 per second.
 *  - Scopes are picked when the token is made: r_employees (people) and
 *    r_account (departments). A missing scope is HTTP 403.
 *  - /employees pages with limit/offset. Departments come as ids, so their
 *    names are looked up once and added as `department_name`.
 */
import { HrError } from './errors';
import { HrHttp } from './http';
import { cleanSubdomain, flattenRecord, listIn, type HrProvider, type HrRecord, recordsFrom } from './types';

const PAGE = 100;
const MAX_PAGES = 500;
type Row = Record<string, unknown>;

export const workable: HrProvider = {
  id: 'workable',
  name: 'Workable',
  fields: [
    {
      key: 'subdomain',
      label: 'Workable subdomain',
      secret: false,
      required: true,
      placeholder: 'acme',
      help: 'Look at the address bar when you are signed in to Workable: for https://acme.workable.com the subdomain is "acme".',
    },
    {
      key: 'api_key',
      label: 'API access token',
      secret: true,
      required: true,
      help: 'In Workable select your name (top right), then Integrations, then Generate new token. Tick r_employees and r_account. The token is shown only once.',
    },
    {
      key: 'member_id',
      label: 'HR admin member ID (optional)',
      secret: false,
      required: false,
      placeholder: 'Leave blank unless unpublished employees are missing',
      help: 'A Workable token sees only published employee profiles. To include drafts, enter the member ID of a Workable HR admin.',
    },
  ],

  normalise(input) {
    const errors: Record<string, string> = {};
    const subdomain = cleanSubdomain(input.subdomain, 'workable.com');
    if (!subdomain) errors.subdomain = 'Enter the part before ".workable.com", for example "acme".';
    const token = (input.api_key ?? '').trim();
    if (!token) errors.api_key = 'Enter the API access token.';
    else if (token.length > 400 || /\s/.test(token)) errors.api_key = 'This does not look like a Workable access token.';
    const memberId = (input.member_id ?? '').trim();
    if (memberId && !/^[A-Za-z0-9_-]{1,64}$/.test(memberId)) errors.member_id = 'A member ID has letters and numbers only.';
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, value: { credentials: { api_key: token }, config: { subdomain: subdomain!, ...(memberId ? { member_id: memberId } : {}) } } };
  },

  client(conn, base) {
    const sub = conn.config.subdomain;
    return new HrHttp({
      provider: 'Workable',
      baseUrl: base ? `${base}/workable/${encodeURIComponent(sub)}/spi/v3` : `https://${sub}.workable.com/spi/v3`,
      headers: { Authorization: `Bearer ${conn.credentials.api_key}` },
      minIntervalMs: base ? 0 : 1050,
      params: { subdomain: sub, domain: 'workable.com' },
      // Workable answers 404 both for an unknown subdomain and for an account
      // without Employee Management.
      classify: (status, path) => (status === 404 && path.startsWith('employees') ? 'WRONG_SUBDOMAIN' : undefined),
    });
  },

  async test(http, conn) {
    const data = await http.get<{ employees?: unknown[]; total_count?: number; totalCount?: number }>('employees', { limit: 10, member_id: conn.config.member_id });
    if (!data || !Array.isArray(data.employees)) throw new HrError('BAD_RESPONSE', { provider: 'Workable' });
    const total = data.total_count ?? data.totalCount;
    let company: string | null = null;
    try {
      company = (await http.get<{ name?: string }>(`accounts/${encodeURIComponent(conn.config.subdomain)}`))?.name?.trim() || null;
    } catch {
      /* needs r_jobs: fine without */
    }
    const count = typeof total === 'number' ? `: ${total} employee${total === 1 ? '' : 's'} visible` : '';
    return { accountName: company ?? conn.config.subdomain, summary: `Connected to Workable${company ? ` (${company})` : ''}${count}.` };
  },

  async employees(http, conn) {
    const member = conn.config.member_id;
    const departments = new Map<string, string>();
    try {
      const rows = listIn<Row>(await http.get<unknown>('departments'), 'departments', 'Workable');
      for (const d of rows) if (d.id !== undefined && typeof d.name === 'string') departments.set(String(d.id), d.name);
    } catch (e) {
      // Without r_account the department names cannot be read; the ids stay.
      if (!(e instanceof HrError && (e.code === 'NO_ACCESS' || e.code === 'BAD_RESPONSE'))) throw e;
    }
    const out: HrRecord[] = [];
    for (let page = 0, offset = 0; page < MAX_PAGES; page++, offset += PAGE) {
      const data = await http.get<unknown>('employees', { limit: PAGE, offset, member_id: member });
      const rows = listIn<Row>(data, 'employees', 'Workable');
      const meta = (data && !Array.isArray(data) ? data : {}) as { total_count?: number; totalCount?: number };
      for (const r of rows) {
        const dep = r.department_id !== undefined && r.department_id !== null ? departments.get(String(r.department_id)) : undefined;
        out.push({ id: String(r.id), data: flattenRecord(dep ? { ...r, department_name: dep } : r) });
      }
      const total = meta.total_count ?? meta.totalCount;
      if (rows.length < PAGE || (typeof total === 'number' && offset + rows.length >= total)) break;
    }
    return out;
  },

  fromExport(data) {
    return recordsFrom(listIn(data, 'employees', 'Workable'), this.idKeys);
  },
  idKeys: ['id', 'employee_number', 'Employee number'],
  exportHelp: 'In Workable: People, then Export as CSV. A JSON answer of the Workable API works too.',

  template: {
    first_name: ['firstname'],
    last_name: ['lastname'],
    email: ['work_email', 'email'],
    employee_id: ['employee_number'],
    department: ['department_name', 'department'],
    location: ['location.name', 'location'],
    job_level: [],
    job_role: ['job_title'],
    manager: ['manager_id'],
    status: ['state'],
  },
  statuses: { published: 'ACTIVE', active: 'ACTIVE', inactive: 'INACTIVE', terminated: 'INACTIVE', draft: 'PENDING' },
};
