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
  /** What Spectra uses it for, shown in the data check. */
  use?: string;
  /** Mandatory, but can be given per person in the review table when HR doesn't hold it. */
  fillInReview?: boolean;
}

export const LMS_FIELDS: LmsField[] = [
  { key: 'first_name', label: 'First name', required: true, use: 'Spectra needs it to create the account.' },
  { key: 'last_name', label: 'Last name', required: true, use: 'Spectra needs it to create the account.' },
  { key: 'email', label: 'Work email', required: true, hint: 'Used to sign in, and to find people who are already here.', use: 'Spectra needs it to sign in and to send the welcome email.' },
  { key: 'employee_id', label: 'Employee ID', required: false, use: 'Shown in user lists and exports.' },
  { key: 'department', label: 'Department', required: false, list: 'department', use: 'Used for reports, assigning courses by department, and learning paths.' },
  { key: 'location', label: 'Location', required: false, list: 'location', use: 'Used for reports and assigning courses by location.' },
  { key: 'job_level', label: 'Job level', required: false, list: 'job_level', use: 'Used for reports and level-based learning paths.' },
  // Mandatory for imports (owner, 2026-12-11: "make the job role mandatory").
  { key: 'job_role', label: 'Job role', required: true, fillInReview: true, use: 'Spectra needs it: courses, learning paths and suggestions are given by role.' },
  { key: 'manager', label: 'Manager', required: false, hint: 'The HR field that holds the manager\'s HR employee ID.', use: 'Lets managers see and support their team\'s learning.' },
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
/**
 * Personal data Spectra never reads, tested against EVERY part of a field's
 * name (so `Present_Address.childValues.CITY` and `bank.iban` are caught).
 * This is the first guard; the second is that only mapped or chosen fields
 * are kept at all (keepOnly, owner 2026-12-12).
 */
const SENSITIVE = /^(ssn|sin|nin|nino|national_?insurance\w*|national_?id\w*|tax_?(id|code|number)\w*|bank\w*|iban|swift|sort_?code|account_?number|salary\w*|pay_?rate\w*|payrate\w*|pay\w*per\w*|compensation\w*|remuneration\w*|passport\w*|visa\w*|date_?of_?birth|dob|birth\w*|age|gender|sex|ethnicity|race|religion|nationality|marital\w*|health\w*|disabilit\w*|medical\w*|blood\w*|photo\w*|avatar\w*|image\w*|gravatar|\w*address\w*|address\d*|street\w*|pincode|postcode|zip\w*|mobile\w*|\w*phone\w*|home\w*|personal_?email|emergency\w*|dependent\w*|dependant\w*|education\w*|work_?experience|facebook|instagram|twitter\w*|linkedin|pinterest|ip)$/i;

/** True when any part of the field's path is personal data Spectra never reads. */
export function isSensitive(path: string): boolean {
  return path.split(/[.[\]]+/).filter(Boolean).some((part) => SENSITIVE.test(part.trim().replace(/[\s-]+/g, '_')));
}

export function withoutSensitive(records: HrRecord[]): HrRecord[] {
  return records.map((r) => {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r.data)) if (!isSensitive(k)) data[k] = v;
    return { id: r.id, data };
  });
}

/**
 * Data minimisation (owner 2026-12-12): of everything read, keep only the
 * fields Spectra uses: the HR system's ready-made mapping, the admin's choices
 * and the AI's. The field NAMES of the rest stay in the catalogue (with masked
 * shapes) so an admin can pick one; picking it reads the employees again.
 */
export function keptPaths(provider: HrProvider, saved: FieldChoices, extra: (string | null | undefined)[] = []): Set<string> {
  const keep = new Set<string>();
  for (const paths of Object.values(provider.template)) for (const p of paths) keep.add(p);
  for (const p of Object.values(saved)) if (p) keep.add(p);
  for (const p of extra) if (p) keep.add(p);
  return keep;
}

export function keepOnly(records: HrRecord[], keep: Set<string>): HrRecord[] {
  return records.map((r) => ({ id: r.id, data: Object.fromEntries(Object.entries(r.data).filter(([k]) => keep.has(k))) }));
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
  /** What the field holds, judged from its values (no values are kept). */
  kind?: ValueKind;
}

export type ValueKind = 'text' | 'number' | 'date' | 'email' | 'yes/no';

/** The kind of one value. */
export function kindOf(v: unknown): ValueKind {
  if (typeof v === 'boolean') return 'yes/no';
  const s = String(v).trim();
  if (/^(true|false|yes|no)$/i.test(s)) return 'yes/no';
  const t = inferType(s);
  if (t === 'email') return 'email';
  if (t === 'date') return 'date';
  if (t === 'number') return 'number';
  return 'text';
}

/** The most common kind among values (ties go to text). */
export function mainKind(values: unknown[]): ValueKind | null {
  if (!values.length) return null;
  const n = new Map<ValueKind, number>();
  for (const v of values) { const k = kindOf(v); n.set(k, (n.get(k) ?? 0) + 1); }
  let best: ValueKind = 'text';
  let most = -1;
  for (const [k, c] of n) if (c > most || (c === most && k === 'text')) { best = k; most = c; }
  return best;
}

export function catalogue(records: HrRecord[]): CatalogueField[] {
  const filled = new Map<string, number>();
  const seen = new Map<string, Set<string>>();
  const raw = new Map<string, unknown[]>();
  for (const r of records) {
    for (const [k, v] of Object.entries(r.data)) {
      filled.set(k, (filled.get(k) ?? 0) + 1);
      const list = raw.get(k) ?? [];
      if (list.length < 200) list.push(v);
      raw.set(k, list);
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
        kind: mainKind(raw.get(path) ?? []) ?? 'text',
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

/**
 * The data check (owner, 2026-12-11): for every Spectra field, whether Spectra
 * needs it, how many of the people being imported have it in the HR system,
 * what is wrong and what to do next. Information only: it never blocks the
 * import on its own (missing mandatory values are already counted as people
 * who can't be imported).
 */
export type FieldHealthState =
  | 'ok' //            everyone has it
  | 'partly' //        some people have it
  | 'empty' //         a field is chosen, but nobody being imported has a value
  | 'not_filled' //    the HR system has the field, but it is empty for everyone
  | 'not_in_system' // the HR system doesn't store it at all
  | 'not_chosen' //    left as "Don't import" (or not found) while the HR system has candidates
  | 'id_chosen' //     an internal ID number chosen for a list field that has a name next to it
  | 'looks_wrong'; //  the chosen field can't hold this (yes/no, a date, numbers, a kind of worker)

export interface FieldHealth {
  key: string;
  label: string;
  required: boolean;
  use: string;
  from: string | null;
  /** People who would be imported (not left, not yet started). */
  people: number;
  /** Of those, how many have a value. */
  filled: number;
  state: FieldHealthState;
  /** One plain sentence: what is wrong, or that it's fine. */
  message: string;
  /** The next step, or null when nothing is needed. */
  action: string | null;
  /** True when this stops the import until it is fixed. */
  blocking: boolean;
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
  health: FieldHealth[];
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

  const present = new Set<string>();
  for (const r of records) for (const k of Object.keys(r.data)) present.add(k);
  for (const f of LMS_FIELDS) {
    if (f.required && !from.get(f.key) && !f.fillInReview) {
      const known = provider.template[f.key] ?? [];
      const emptyInHr = records.length > 0 && known.length > 0 && !known.some((p) => present.has(p));
      problems.push({
        field: f.key,
        message: emptyInHr
          ? `Spectra needs ${f.label.toLowerCase()}, and it's empty in ${provider.name} for everyone. Fill it in ${provider.name}, then select Read again.`
          : `Choose the HR field that holds ${f.label.toLowerCase()}.`,
      });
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

  const health = fieldHealth(provider, records.length ? imported : records, from);
  for (const h of health) {
    if (h.state !== 'looks_wrong') continue;
    const isList = (LIST_KEYS as string[]).includes(h.key);
    // A list field fed from the wrong HR field: one clear problem about the field, not one per odd value.
    if (isList) for (let i = problems.length - 1; i >= 0; i--) if (problems[i].field === h.key && problems[i].value !== undefined) problems.splice(i, 1);
    if (h.required || isList) problems.push({ field: h.key, message: `${h.label}: ${h.message} ${h.action ?? ''}`.trim() });
  }

  // An optional field with no HR field is left alone by the import (never cleared).
  const skipped = LMS_FIELDS.filter((f) => (!f.required || f.fillInReview) && !from.get(f.key)).map((f) => f.key);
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
    health,
  };
}

/** What each Spectra field may hold. */
const EXPECTS: Record<string, ValueKind[]> = {
  first_name: ['text'], last_name: ['text'], email: ['email'], employee_id: ['text', 'number'],
  department: ['text'], location: ['text'], job_level: ['text', 'number'], job_role: ['text'],
  manager: ['text', 'number'], status: ['text'],
};
const KIND_TEXT: Record<ValueKind, string> = {
  'yes/no': 'only holds yes/no values', date: 'holds dates', number: 'holds numbers (often an internal ID)', email: 'holds email addresses', text: 'holds text',
};
/** Field names that describe the kind of worker, not the job. */
const WORKER_TYPE = /(^|[._])(person|employee|employment|worker|staff|contract|contractor)?_?(type|category|class|classification|kind)$/i;

/** Why a chosen field can't hold this Spectra field, or null when it can. */
export function looksWrong(key: string, path: string, values: unknown[]): string | null {
  const kind = mainKind(values);
  const allowed = EXPECTS[key];
  if (kind && allowed && !allowed.includes(kind)) return KIND_TEXT[kind];
  if (key === 'job_role' && WORKER_TYPE.test(path)) return 'says what kind of worker someone is (for example employee or contractor), not their job';
  return null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The data check for every Spectra field (see FieldHealth). */
export function fieldHealth(provider: HrProvider, people: HrRecord[], from: Map<string, string | null>): FieldHealth[] {
  const hr = provider.name;
  const n = people.length;
  const present = new Set<string>();
  for (const r of people) for (const k of Object.keys(r.data)) present.add(k);
  const inProfile = (label: string) => `In ${hr}, open each person's profile and fill in ${label}, then select Read again here.`;

  const reviewNote = (label: string) => ` Or give each person's ${label} in the review table before importing.`;
  return LMS_FIELDS.map((f): FieldHealth => {
    const h = one(f);
    const isList = !!f.list;
    const blocking =
      (h.state === 'looks_wrong' && (f.required || isList)) ||
      (h.state === 'id_chosen' && isList) ||
      (f.required && !f.fillInReview && ['not_chosen', 'not_filled', 'empty'].includes(h.state));
    if (f.fillInReview && ['not_chosen', 'not_filled', 'empty', 'partly'].includes(h.state) && h.action) h.action += reviewNote(f.label.toLowerCase());
    return { ...h, blocking };
  });

  function one(f: LmsField): Omit<FieldHealth, 'blocking'> {
    const path = from.get(f.key) ?? null;
    const label = f.label.toLowerCase();
    const base = { key: f.key, label: f.label, required: f.required, use: f.use ?? f.hint ?? '', from: path, people: n };
    const known = provider.template[f.key] ?? [];

    const emptyInHr = known.length > 0 && !known.some((p) => present.has(p));
    if (!path && emptyInHr) {
      return {
        ...base, filled: 0, state: 'not_filled' as const,
        message: `${hr} has a ${label} field, but it's empty for all ${plural(n, 'person', 'people')}.`,
        action: f.required ? `${inProfile(label)}${f.fillInReview ? '' : " Spectra needs it: nobody can be imported until it's filled."}` : inProfile(label),
      };
    }
    if (!path) {
      if (f.required) {
        return { ...base, filled: 0, state: 'not_chosen' as const, message: `Spectra needs ${label}, and no ${hr} field is chosen for it.`, action: `Choose the ${hr} field that holds ${label} in the table below.` };
      }
      if (f.key === 'status') {
        return { ...base, filled: 0, state: 'not_chosen' as const, message: 'No employment status is chosen, so everyone counts as a current employee.', action: `Choose ${hr}'s status field if some people have left or haven't started yet.` };
      }
      if (known.length === 0) {
        return { ...base, filled: 0, state: 'not_in_system' as const, message: `${hr} doesn't store ${label}.`, action: f.list ? `Set it in Spectra for each person, or leave it out. Optional.` : 'Optional: nothing to do.' };
      }
      return { ...base, filled: 0, state: 'not_chosen' as const, message: `No ${hr} field is chosen for ${label}.`, action: `Choose one in the table below, or leave it out. Optional.` };
    }

    const filled = people.filter((r) => {
      const v = r.data[path];
      return v !== null && v !== undefined && String(v).trim() !== '';
    }).length;

    if (f.list && /\.id$/i.test(path) && present.has(path.replace(/\.id$/i, '.name'))) {
      const better = path.replace(/\.id$/i, '.name');
      return { ...base, filled, state: 'id_chosen' as const, message: `"${path}" is ${hr}'s internal ID number, which can't match your ${label} names.`, action: `Choose "${better}" for ${f.label} instead.` };
    }
    const wrong = looksWrong(f.key, path, people.map((r) => r.data[path]).filter((v) => v !== null && v !== undefined && String(v).trim() !== ''));
    if (wrong) {
      const better = known.find((p) => p !== path && present.has(p));
      return {
        ...base, filled, state: 'looks_wrong' as const,
        message: `"${path}" ${wrong}, so it can't be the ${label}.`,
        action: better
          ? `Choose "${better}" for ${f.label} instead.`
          : f.required
            ? `${hr}'s ${label} field is empty or missing. ${inProfile(label)} Spectra needs it.`
            : `Choose "Don't import", or another field that holds the ${label}.`,
      };
    }
    if (n === 0 || filled === n) {
      return { ...base, filled, state: 'ok' as const, message: n ? `All ${plural(n, 'person', 'people')} have it.` : 'Nobody to import yet.', action: null };
    }
    const missing = n - filled;
    if (filled === 0) {
      return {
        ...base, filled, state: 'empty' as const,
        message: `"${path}" is empty for all ${plural(n, 'person', 'people')}.`,
        action: f.required ? `${inProfile(label)}${f.fillInReview ? '' : ' Without it nobody can be imported.'}` : `${inProfile(label)} Or choose another field.`,
      };
    }
    return {
      ...base, filled, state: 'partly' as const,
      message: `${plural(missing, 'person', 'people')} of ${n} ${missing === 1 ? 'has' : 'have'} no ${label}.`,
      action: f.required
        ? `${inProfile(label)} Until then ${missing === 1 ? 'that person is' : 'those people are'} left out of the import.`
        : `${inProfile(label)} Optional: they're imported without it.`,
    };
  }
}
