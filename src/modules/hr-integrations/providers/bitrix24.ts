/**
 * Bitrix24 (owner 2026-12-12: connect by API and by file).
 *
 * Auth: an inbound webhook address made in Bitrix24 (Developer resources, then
 * Other, then Inbound webhook, with the "Users" and "Departments" rights):
 * https://<portal>.bitrix24.<tld>/rest/<user id>/<code>/. Only Bitrix24 cloud
 * hosts are accepted (no free-form host). Users: user.get, 50 a page, the
 * answer's `next` is the next `start`. UF_DEPARTMENT holds department ids;
 * their names come from department.get, joined in as department_name.
 */
import { HrError } from './errors';
import { HrHttp } from './http';
import { flattenRecord, listIn, recordsFrom, type HrProvider, type HrRecord } from './types';

const HOST = /^[a-z0-9][a-z0-9-]{0,62}\.bitrix24\.[a-z]{2,6}(\.[a-z]{2})?$/i;
const MAX_PAGES = 1000; // 50,000 people
type Row = Record<string, unknown>;

/** Clean a pasted webhook address to https://host/rest/<id>/<code>, or null. */
export function cleanWebhook(raw: string | undefined): string | null {
  let u: URL;
  try { u = new URL((raw ?? '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !HOST.test(u.hostname) || u.username || u.password || u.port) return null;
  const m = /^\/rest\/(\d{1,10})\/([A-Za-z0-9]{6,64})(\/|\/[a-z.]+(\.json)?)?$/.exec(u.pathname);
  return m ? `https://${u.hostname.toLowerCase()}/rest/${m[1]}/${m[2]}` : null;
}

export const bitrix24: HrProvider = {
  id: 'bitrix24',
  name: 'Bitrix24',
  fields: [
    {
      key: 'webhook_url',
      label: 'Inbound webhook address',
      secret: true,
      required: true,
      placeholder: 'https://yourcompany.bitrix24.com/rest/1/abc123…/',
      help: 'In Bitrix24: Developer resources, then Other, then Inbound webhook. Give it the Users and Departments rights and copy the address.',
    },
  ],

  normalise(input) {
    const url = cleanWebhook(input.webhook_url);
    if (!url) return { ok: false, errors: { webhook_url: 'Paste the whole inbound webhook address from Bitrix24, like https://yourcompany.bitrix24.com/rest/1/abc123…/' } };
    return { ok: true, value: { credentials: { webhook_url: url }, config: { portal: new URL(url).hostname } } };
  },

  client(conn, base) {
    const url = new URL(conn.credentials.webhook_url);
    return new HrHttp({
      provider: 'Bitrix24',
      baseUrl: base ? `${base}/bitrix${url.pathname}` : conn.credentials.webhook_url,
      headers: {},
      minIntervalMs: 500,
      classify: (status) => (status === 401 ? 'INVALID_API_KEY' : status === 403 ? 'NO_ACCESS' : status === 404 ? 'INVALID_API_KEY' : undefined),
    });
  },

  async test(http, conn) {
    const data = await http.get<{ result?: unknown }>('user.get.json', { start: 0 });
    listIn(data, 'result', 'Bitrix24');
    const portal = conn.config.portal ?? null;
    return { accountName: portal, summary: `Connected to Bitrix24${portal ? ` (${portal})` : ''}. Employee data can be read.` };
  },

  async employees(http) {
    const people: Row[] = [];
    let start: number | undefined = 0;
    for (let page = 0; page < MAX_PAGES && start !== undefined; page++) {
      const data: { result?: unknown; next?: number } = await http.get('user.get.json', { start });
      people.push(...listIn<Row>(data, 'result', 'Bitrix24'));
      start = typeof data?.next === 'number' ? data.next : undefined;
    }
    let names = new Map<string, unknown>();
    try {
      const deps = await http.get<unknown>('department.get.json');
      names = new Map(listIn<Row>(deps, 'result', 'Bitrix24').map((d) => [String(d.ID), d.NAME]));
    } catch (e) {
      if (!(e instanceof HrError && (e.code === 'NO_ACCESS' || e.code === 'BAD_RESPONSE'))) throw e;
    }
    return people.map((p): HrRecord => {
      const dep = Array.isArray(p.UF_DEPARTMENT) && p.UF_DEPARTMENT.length ? names.get(String(p.UF_DEPARTMENT[0])) : undefined;
      return { id: String(p.ID), data: flattenRecord(dep ? { ...p, department_name: dep } : p) };
    });
  },

  fromExport(data) {
    return recordsFrom(listIn<Row>(data, 'result', 'Bitrix24'), this.idKeys);
  },
  idKeys: ['ID', 'id', 'User ID'],
  exportHelp: 'In Bitrix24: Employees, then the list menu, then Export to Excel (save it as CSV). A JSON answer of user.get works too.',

  template: {
    first_name: ['NAME', 'First name'],
    last_name: ['LAST_NAME', 'Last name'],
    email: ['EMAIL', 'E-mail'],
    employee_id: ['ID'],
    department: ['department_name', 'Department'],
    location: [],
    job_level: [],
    job_role: ['WORK_POSITION', 'Position'],
    manager: [],
    status: ['ACTIVE'],
  },
  statuses: { true: 'ACTIVE', false: 'INACTIVE', y: 'ACTIVE', n: 'INACTIVE', '1': 'ACTIVE', '0': 'INACTIVE' },
};
