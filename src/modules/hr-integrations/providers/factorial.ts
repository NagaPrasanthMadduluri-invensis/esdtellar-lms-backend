/**
 * Factorial HR (owner 2026-12-12: connect by API and by file).
 *
 * Auth: an API key in the x-api-key header (Factorial: Settings, then API
 * keys). Base https://api.factorialhr.com/api/2026-10-01/resources. Employees:
 * GET employees/employees?limit=100&after_id=<end_cursor>, answered as
 * { data, meta: { has_next_page, end_cursor } }. The employee record holds ids
 * only, so locations and teams are read from their own lists and joined in as
 * location.name and team.name (the approved mapping).
 */
import { HrError } from './errors';
import { HrHttp } from './http';
import { flattenRecord, listIn, recordsFrom, type HrProvider, type HrRecord } from './types';

const BASE = 'https://api.factorialhr.com/api/2026-10-01/resources';
const PAGE = 100;
const MAX_PAGES = 500;
type Row = Record<string, unknown>;

async function all(http: HrHttp, path: string): Promise<Row[]> {
  const out: Row[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await http.get<{ data?: Row[]; meta?: { has_next_page?: boolean; end_cursor?: string } }>(path, { limit: PAGE, after_id: after });
    out.push(...listIn<Row>(data, 'data', 'Factorial HR'));
    const meta = (data as { meta?: { has_next_page?: boolean; end_cursor?: string } })?.meta;
    if (!meta?.has_next_page || !meta.end_cursor) break;
    after = meta.end_cursor;
  }
  return out;
}

/** Optional lists (a key may not see teams or locations): missing ones are skipped. */
async function maybe(http: HrHttp, path: string): Promise<Row[]> {
  try { return await all(http, path); } catch (e) {
    if (e instanceof HrError && (e.code === 'NO_ACCESS' || e.code === 'BAD_RESPONSE')) return [];
    throw e;
  }
}

export const factorial: HrProvider = {
  id: 'factorialhr',
  name: 'Factorial HR',
  fields: [
    { key: 'api_key', label: 'API key', secret: true, required: true, help: 'In Factorial: Settings, then API keys, then New API key. An admin\'s key sees every employee.' },
  ],

  normalise(input) {
    const key = (input.api_key ?? '').trim();
    if (!key) return { ok: false, errors: { api_key: 'Enter the API key.' } };
    if (key.length > 2000 || /\s/.test(key)) return { ok: false, errors: { api_key: 'This does not look like a Factorial API key.' } };
    return { ok: true, value: { credentials: { api_key: key }, config: {} } };
  },

  client(conn, base) {
    return new HrHttp({
      provider: 'Factorial HR',
      baseUrl: base ? `${base}/factorial` : BASE,
      headers: { 'x-api-key': conn.credentials.api_key },
      minIntervalMs: 200,
      classify: (status) => (status === 401 ? 'INVALID_API_KEY' : status === 403 ? 'NO_ACCESS' : undefined),
    });
  },

  async test(http) {
    const data = await http.get<unknown>('employees/employees', { limit: 1 });
    listIn(data, 'data', 'Factorial HR');
    return { accountName: null, summary: 'Connected to Factorial HR. Employee data can be read.' };
  },

  async employees(http) {
    const [people, locations, teams] = await Promise.all([all(http, 'employees/employees'), maybe(http, 'locations/locations'), maybe(http, 'teams/teams')]);
    const locationName = new Map(locations.map((l) => [String(l.id), l.name]));
    const teamOf = new Map<string, unknown>();
    for (const t of teams) for (const id of (Array.isArray(t.employee_ids) ? t.employee_ids : [])) if (!teamOf.has(String(id))) teamOf.set(String(id), t.name);
    return people.map((p): HrRecord => {
      const extra: Row = {};
      if (p.location_id !== undefined && locationName.has(String(p.location_id))) extra.location = { name: locationName.get(String(p.location_id)) };
      if (teamOf.has(String(p.id))) extra.team = { name: teamOf.get(String(p.id)) };
      return { id: String(p.id), data: flattenRecord({ ...p, ...extra }) };
    });
  },

  fromExport(data) {
    return recordsFrom(listIn<Row>(data, 'data', 'Factorial HR'), this.idKeys);
  },
  idKeys: ['id', 'ID', 'Employee ID'],
  exportHelp: 'In Factorial: Employees, then Export, as CSV. A JSON answer of the Factorial API works too.',

  template: {
    first_name: ['first_name', 'First name'],
    last_name: ['last_name', 'Last name'],
    email: ['email', 'Email'],
    employee_id: ['id', 'identifier'],
    department: ['team.name', 'Team'],
    location: ['location.name', 'Location'],
    job_level: [],
    job_role: ['job_position.name', 'job_title', 'Job title'],
    manager: ['manager_id'],
    status: ['active'],
  },
  statuses: { true: 'ACTIVE', false: 'INACTIVE', active: 'ACTIVE', inactive: 'INACTIVE', terminated: 'INACTIVE' },
};
