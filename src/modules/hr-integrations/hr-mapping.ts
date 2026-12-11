/**
 * Field and value matching for an HR import. Pure (no I/O), so the rules are
 * unit-tested without a database (hr-mapping.spec.ts).
 *
 * Owner decisions, 2026-12-11 (v2 docs/briefs/2026-12-11-hrms-integrations-plan.md):
 *  - first name, last name and work email must be matched to an HR field;
 *  - every HR department, location and job level an imported person has must
 *    match one the organization ALREADY has. An unmatched value is an error
 *    that blocks the import; nothing is created and nothing is ignored;
 *  - every HR employment status must be told apart (active, on leave, not
 *    started yet, left) so leavers and future starters are handled right.
 */
import type { HubEmployee } from '@/modules/hris/hris-plan';

import { HR_STATUSES, type HrProvider, type HrRecord, type HrStatus } from './providers';

export type ListKey = 'department' | 'location' | 'job_level';
export const LIST_KEYS: ListKey[] = ['department', 'location', 'job_level'];

export interface LmsField {
  key: string;
  label: string;
  required: boolean;
  list?: ListKey;
  hint?: string;
}

export const LMS_FIELDS: LmsField[] = [
  { key: 'first_name', label: 'First name', required: true },
  { key: 'last_name', label: 'Last name', required: true },
  { key: 'email', label: 'Work email', required: true, hint: 'Used to sign in, and to find people who are already here.' },
  { key: 'employee_id', label: 'Employee ID', required: false },
  { key: 'department', label: 'Department', required: false, list: 'department' },
  { key: 'location', label: 'Location', required: false, list: 'location' },
  { key: 'job_level', label: 'Job level', required: false, list: 'job_level' },
  { key: 'job_role', label: 'Job role', required: false },
  { key: 'manager', label: 'Manager', required: false, hint: 'The HR field that holds the manager\'s HR employee ID.' },
  { key: 'status', label: 'Employment status', required: false, hint: 'Tells current staff from leavers and future starters. Not matched: everyone counts as current.' },
];
export const LMS_FIELD_KEYS = LMS_FIELDS.map((f) => f.key);

export const STATUS_LABELS: Record<HrStatus, string> = {
  ACTIVE: 'Working',
  LEAVE: 'On leave',
  PENDING: 'Not started yet',
  INACTIVE: 'Left',
};

/**
 * Paths never kept from an HR record: nothing the LMS needs, and the most
 * sensitive data an HR system holds. Dropped as soon as a record is read.
 */
const SENSITIVE = /(^|\.)(ssn|sin|nin|nino|national_?insurance\w*|national_?id\w*|tax_?(id|code|number)\w*|bank\w*|iban|swift|sort_?code|account_?number|salary\w*|pay_?rate\w*|payrate\w*|pay\w*per\w*|compensation\w*|passport\w*|visa\w*|date_?of_?birth|dob|birth\w*|gender|sex|ethnicity|race|religion|marital\w*|health\w*|disabilit\w*|medical\w*|photo\w*|avatar\w*|image\w*)$/i;

export function withoutSensitive(records: HrRecord[]): HrRecord[] {
  return records.map((r) => {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r.data)) if (!SENSITIVE.test(k)) data[k] = v;
    return { id: r.id, data };
  });
}

/* ── Masking (ported from hris-hub src/lib/ai/mask.ts) ───────────────── */

function inferType(s: string): 'email' | 'date' | 'phone' | 'number' | 'url' | 'text' {
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return 'email';
  if (/^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/.test(s) || /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(s)) return 'date';
  if (/^\+?[\d\s().-]{7,}$/.test(s) && /\d{6,}/.test(s.replace(/\D/g, ''))) return 'phone';
  if (/^-?\d+(\.\d+)?$/.test(s)) return 'number';
  if (/^https?:\/\//i.test(s)) return 'url';
  return 'text';
}

/** A value's SHAPE, never the value: what a person needs to choose a field. */
export function maskValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '(empty)';
  if (typeof v === 'boolean') return String(v);
  const s = String(v).trim();
  switch (inferType(s)) {
    case 'email': {
      const [u, d] = s.split('@');
      return `${u.slice(0, 1)}***@${d}`;
    }
    case 'date':
      return s.replace(/\d/g, '9');
    case 'phone':
      return s.replace(/\d(?=\d{2})/g, '9');
    case 'number':
      return `${s.replace(/\D/g, '').length}-digit number`;
    case 'url':
      return 'a web address';
    default:
      if (s.length <= 2) return s;
      return `${s[0]}${'•'.repeat(Math.min(s.length - 1, 8))} (${s.length} letters)`;
  }
}

/* ── Field catalogue ─────────────────────────────────────────────────── */

export interface CatalogueField {
  path: string;
  /** Share of employees with a value, 0..1. */
  fill: number;
  /** Up to three masked examples. */
  examples: string[];
  /** How many different values: a small number marks a list field. */
  distinct: number;
}

export function catalogue(records: HrRecord[]): CatalogueField[] {
  const filled = new Map<string, number>();
  const seen = new Map<string, Set<string>>();
  for (const r of records) {
    for (const [k, v] of Object.entries(r.data)) {
      filled.set(k, (filled.get(k) ?? 0) + 1);
      const set = seen.get(k) ?? new Set<string>();
      if (set.size < 1000) set.add(String(v));
      seen.set(k, set);
    }
  }
  const total = records.length || 1;
  return [...filled.entries()]
    .map(([path, n]) => {
      const values = [...(seen.get(path) ?? [])];
      return {
        path,
        fill: Math.round((n / total) * 1000) / 1000,
        examples: [...new Set(values.slice(0, 12).map(maskValue))].slice(0, 3),
        distinct: values.length,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/* ── Field matches ───────────────────────────────────────────────────── */

/** Saved choices: LMS field -> HR path, or null for "Don't import". Missing = use the template. */
export type FieldChoices = Record<string, string | null>;

export interface FieldMatch {
  key: string;
  from: string | null;
  origin: 'you' | 'template' | 'none';
}

export function fieldMatches(provider: HrProvider, paths: Set<string>, saved: FieldChoices): FieldMatch[] {
  return LMS_FIELDS.map((f) => {
    if (Object.prototype.hasOwnProperty.call(saved, f.key)) {
      const from = saved[f.key];
      // A saved path the HR system no longer sends falls back to "not matched".
      if (from === null || paths.has(from)) return { key: f.key, from, origin: 'you' as const };
      return { key: f.key, from: null, origin: 'none' as const };
    }
    const from = (provider.template[f.key] ?? []).find((p) => paths.has(p)) ?? null;
    return { key: f.key, from, origin: from ? ('template' as const) : ('none' as const) };
  });
}

/* ── Value matches and readiness ─────────────────────────────────────── */

export interface ListEntry {
  id: number;
  name: string;
}

/** Saved value choices. Keys are HR values as normalise() writes them. */
export interface ValueChoices {
  department?: Record<string, number>;
  location?: Record<string, number>;
  job_level?: Record<string, number>;
  status?: Record<string, HrStatus>;
}

export const normalise = (v: string): string => v.trim().replace(/\s+/g, ' ').toLowerCase();

export interface ValueRow<T> {
  value: string;
  count: number;
  match: T | null;
  origin: 'you' | 'auto' | 'template' | null;
}

export interface MatchProblem {
  field: string;
  message: string;
  value?: string;
  count?: number;
}

export interface Analysis {
  values: {
    department: ValueRow<ListEntry>[];
    location: ValueRow<ListEntry>[];
    job_level: ValueRow<ListEntry>[];
    status: ValueRow<HrStatus>[];
  };
  problems: MatchProblem[];
  ready: boolean;
  /** Only when ready: the records in the import plan's shape. */
  employees: HubEmployee[];
  /** Fields matched to "Don't import": the import leaves them alone. */
  skipped: string[];
}

const LIST_LABEL: Record<ListKey, { one: string; where: string }> = {
  department: { one: 'Department', where: 'Workforce structure, Departments' },
  location: { one: 'Location', where: 'Workforce structure, Locations' },
  job_level: { one: 'Job level', where: 'Workforce structure, Job levels' },
};

function text(r: HrRecord, path: string | null): string | null {
  if (!path) return null;
  const v = r.data[path];
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

export function analyse(input: {
  provider: HrProvider;
  records: HrRecord[];
  fields: FieldMatch[];
  values: ValueChoices;
  lists: Record<ListKey, ListEntry[]>;
}): Analysis {
  const { provider, records, values, lists } = input;
  const from = new Map(input.fields.map((f) => [f.key, f.from]));
  const problems: MatchProblem[] = [];

  for (const f of LMS_FIELDS) {
    if (f.required && !from.get(f.key)) {
      problems.push({ field: f.key, message: `Choose the HR field that holds ${f.label.toLowerCase()}.` });
    }
  }

  // 1. Statuses: saved choice, else what the provider documents.
  const statusPath = from.get('status') ?? null;
  const statusCounts = new Map<string, { value: string; count: number }>();
  if (statusPath) {
    for (const r of records) {
      const v = text(r, statusPath);
      if (v === null) continue;
      const k = normalise(v);
      const cur = statusCounts.get(k) ?? { value: v, count: 0 };
      cur.count++;
      statusCounts.set(k, cur);
    }
  }
  const statusOf = new Map<string, HrStatus | null>();
  const statusRows: ValueRow<HrStatus>[] = [...statusCounts.entries()].map(([k, { value, count }]) => {
    const saved = values.status?.[k];
    const known = provider.statuses[k];
    const match = saved && HR_STATUSES.includes(saved) ? saved : known ?? null;
    statusOf.set(k, match);
    if (!match) {
      problems.push({
        field: 'status',
        value,
        count,
        message: `Employment status "${value}" (${count} ${count === 1 ? 'person' : 'people'}): choose whether it means working, on leave, not started yet or left.`,
      });
    }
    return { value, count, match, origin: saved ? 'you' : known ? 'template' : null };
  });

  // Who would be imported: everyone not known to have left or not started.
  const imported = records.filter((r) => {
    const v = text(r, statusPath);
    if (v === null) return true;
    const s = statusOf.get(normalise(v));
    return s !== 'INACTIVE' && s !== 'PENDING';
  });

  // 2. Lists: saved choice (if still an active entry), else the same name.
  const listRows = {} as Record<ListKey, ValueRow<ListEntry>[]>;
  const listMatch = {} as Record<ListKey, Map<string, ListEntry | null>>;
  for (const key of LIST_KEYS) {
    const path = from.get(key) ?? null;
    const byId = new Map(lists[key].map((e) => [e.id, e]));
    const byName = new Map(lists[key].map((e) => [normalise(e.name), e]));
    const counts = new Map<string, { value: string; count: number }>();
    if (path) {
      for (const r of imported) {
        const v = text(r, path);
        if (v === null) continue;
        const k = normalise(v);
        const cur = counts.get(k) ?? { value: v, count: 0 };
        cur.count++;
        counts.set(k, cur);
      }
    }
    const matches = new Map<string, ListEntry | null>();
    listRows[key] = [...counts.entries()]
      .map(([k, { value, count }]) => {
        const savedId = values[key]?.[k];
        const saved = savedId !== undefined ? byId.get(savedId) : undefined;
        const auto = byName.get(k);
        const match = saved ?? auto ?? null;
        matches.set(k, match);
        if (!match) {
          const l = LIST_LABEL[key];
          problems.push({
            field: key,
            value,
            count,
            message: `${l.one} "${value}" (${count} ${count === 1 ? 'person' : 'people'}) isn't in your organization. Match it to one of yours, or add it under ${l.where}.`,
          });
        }
        return { value, count, match, origin: saved ? ('you' as const) : auto ? ('auto' as const) : null };
      })
      .sort((a, b) => Number(a.match !== null) - Number(b.match !== null) || b.count - a.count);
    listMatch[key] = matches;
  }

  // An optional field with no HR field is left alone by the import (never cleared).
  const skipped = LMS_FIELDS.filter((f) => !f.required && !from.get(f.key)).map((f) => f.key);
  const ready = problems.length === 0 && records.length > 0;
  const employees: HubEmployee[] = [];
  if (ready) {
    const hubId = (id: string) => `${provider.id}:${id}`;
    const listId = (key: ListKey, r: HrRecord): string | null => {
      const v = text(r, from.get(key) ?? null);
      if (v === null) return null;
      const m = listMatch[key].get(normalise(v));
      return m ? String(m.id) : null;
    };
    for (const r of records) {
      const s = text(r, statusPath);
      const manager = text(r, from.get('manager') ?? null);
      employees.push({
        id: hubId(r.id),
        remote_id: r.id,
        first_name: text(r, from.get('first_name') ?? null),
        last_name: text(r, from.get('last_name') ?? null),
        work_email: text(r, from.get('email') ?? null),
        employee_number: text(r, from.get('employee_id') ?? null),
        job_title: text(r, from.get('job_role') ?? null),
        department_id: listId('department', r),
        location_id: listId('location', r),
        job_level_id: listId('job_level', r),
        manager_id: manager ? hubId(manager) : null,
        employment_status: s === null ? 'ACTIVE' : statusOf.get(normalise(s)) ?? 'ACTIVE',
      });
    }
  }
  if (records.length === 0) problems.push({ field: 'records', message: 'No employees were read from the HR system.' });

  return {
    values: { department: listRows.department, location: listRows.location, job_level: listRows.job_level, status: statusRows },
    problems,
    ready: problems.length === 0,
    employees,
    skipped,
  };
}
