/**
 * AI suggestions for HR matching (phase 2 of the v2 brief
 * 2026-12-11-hrms-integrations-plan.md). Pure: builds the prompt and the
 * JSON schema, and checks the answer, so both are unit-tested (hr-ai.spec.ts).
 *
 * Privacy (owner, 2026-12-11; ported rule from the HRIS Hub): the model sees
 * field NAMES, fill rates and MASKED examples only, never a person's name,
 * email or any other value of an individual. Department, location, job level
 * and status values are organization structure, not personal data, and are
 * sent as they are so they can be matched.
 *
 * The schema allows only real answers (enums of the HR field paths and of the
 * organization's own list names), so the model cannot invent a field or a
 * department; the answer is still checked again here. Nothing is saved: the
 * admin accepts each suggestion.
 */
import type { CatalogueField, FieldMatch, ListEntry, ListKey, ValueRow } from './hr-mapping';
import { LMS_FIELDS, normalise } from './hr-mapping';
import { HR_STATUSES, type HrStatus } from './providers';

export interface AiFieldSuggestion {
  key: string;
  from: string;
  confidence: number;
  reason: string;
}

export interface AiValueSuggestion {
  list: ListKey | 'status';
  value: string;
  /** An LMS entry for a list; a status for 'status'. */
  match: { id: number; name: string } | HrStatus;
  confidence: number;
  reason: string;
}

export interface HrAiInput {
  providerName: string;
  catalogue: CatalogueField[];
  fields: FieldMatch[];
  values: {
    department: ValueRow<ListEntry>[];
    location: ValueRow<ListEntry>[];
    job_level: ValueRow<ListEntry>[];
    status: ValueRow<HrStatus>[];
  };
  lists: Record<ListKey, ListEntry[]>;
}

const LISTS: ListKey[] = ['department', 'location', 'job_level'];
/** Below this the suggestion is not shown. */
export const MIN_CONFIDENCE = 0.5;
const MAX_CATALOGUE = 400;

/** What is still open: fields without an HR field, values without a match. */
export function openItems(input: HrAiInput) {
  const fields = input.fields.filter((f) => !f.from).map((f) => f.key);
  const values: { list: ListKey | 'status'; value: string }[] = [];
  for (const l of LISTS) for (const r of input.values[l]) if (!r.match) values.push({ list: l, value: r.value });
  for (const r of input.values.status) if (!r.match) values.push({ list: 'status', value: r.value });
  return { fields, values };
}

export function buildRequest(input: HrAiInput) {
  const open = openItems(input);
  const paths = input.catalogue.map((c) => c.path).slice(0, MAX_CATALOGUE);
  const listNames = LISTS.flatMap((l) => input.lists[l].map((e) => e.name));
  const matchEnum = [...new Set([...listNames, ...HR_STATUSES])];

  const context = {
    hr_system: input.providerName,
    lms_fields_to_fill: LMS_FIELDS.filter((f) => open.fields.includes(f.key)).map((f) => ({ key: f.key, label: f.label, hint: f.hint ?? null })),
    hr_fields: input.catalogue.slice(0, MAX_CATALOGUE).map((c) => ({ path: c.path, holds: c.kind ?? 'text', filled: `${Math.round(c.fill * 100)}%`, different_values: c.distinct, looks_like: c.examples })),
    values_to_match: open.values,
    organization_lists: {
      department: input.lists.department.map((e) => e.name),
      location: input.lists.location.map((e) => e.name),
      job_level: input.lists.job_level.map((e) => e.name),
      status: { ACTIVE: 'working now', LEAVE: 'on leave', PENDING: 'not started yet', INACTIVE: 'has left' },
    },
  };

  const system = [
    'You match fields and values from an HR system to a learning platform.',
    'For each LMS field in lms_fields_to_fill, choose the single HR field path that holds it, judging by the path name, what it holds, fill rate and the masked shape of its values. Never choose a yes/no, date or number field for a name, department, location, job role or job level, and never a worker-type or category field for a job role. Skip a field when no HR field clearly fits.',
    'For each item in values_to_match, choose the organization\'s own entry with the same meaning (e.g. "Engg" -> "Engineering", "Blr" -> "Bengaluru"); for list "status" choose ACTIVE, LEAVE, PENDING or INACTIVE. Skip a value when nothing has the same meaning: never guess a different team or place.',
    'confidence is 0 to 1. reason is one short plain-English sentence.',
  ].join(' ');

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['fields', 'values'],
    properties: {
      fields: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'from', 'confidence', 'reason'],
          properties: {
            key: { type: 'string', enum: open.fields.length ? open.fields : ['none'] },
            from: { type: 'string', enum: paths.length ? paths : ['none'] },
            confidence: { type: 'number' },
            reason: { type: 'string' },
          },
        },
      },
      values: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['list', 'value', 'match', 'confidence', 'reason'],
          properties: {
            list: { type: 'string', enum: ['department', 'location', 'job_level', 'status'] },
            value: { type: 'string', enum: open.values.length ? [...new Set(open.values.map((v) => v.value))] : ['none'] },
            match: { type: 'string', enum: matchEnum.length ? matchEnum : ['none'] },
            confidence: { type: 'number' },
            reason: { type: 'string' },
          },
        },
      },
    },
  };

  return { system, user: JSON.stringify(context), schema, open };
}

interface RawAnswer {
  fields?: { key?: unknown; from?: unknown; confidence?: unknown; reason?: unknown }[];
  values?: { list?: unknown; value?: unknown; match?: unknown; confidence?: unknown; reason?: unknown }[];
}

const conf = (c: unknown) => (typeof c === 'number' && Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0);
const why = (r: unknown) => (typeof r === 'string' ? r.trim().slice(0, 200) : '');

/** Keep only suggestions that are open, real and confident enough; one per item. */
export function checkAnswer(input: HrAiInput, answer: RawAnswer | null): { fields: AiFieldSuggestion[]; values: AiValueSuggestion[] } {
  const open = openItems(input);
  const paths = new Set(input.catalogue.map((c) => c.path));
  const fields = new Map<string, AiFieldSuggestion>();
  for (const f of answer?.fields ?? []) {
    const key = String(f.key ?? '');
    const from = String(f.from ?? '');
    const c = conf(f.confidence);
    if (!open.fields.includes(key) || !paths.has(from) || c < MIN_CONFIDENCE) continue;
    if (!fields.has(key) || fields.get(key)!.confidence < c) fields.set(key, { key, from, confidence: c, reason: why(f.reason) });
  }

  const wanted = new Set(open.values.map((v) => `${v.list}|${normalise(v.value)}`));
  const values = new Map<string, AiValueSuggestion>();
  for (const v of answer?.values ?? []) {
    const list = String(v.list ?? '') as ListKey | 'status';
    const value = String(v.value ?? '');
    const k = `${list}|${normalise(value)}`;
    const c = conf(v.confidence);
    if (!wanted.has(k) || c < MIN_CONFIDENCE) continue;
    const original = open.values.find((o) => `${o.list}|${normalise(o.value)}` === k)!.value;
    let match: AiValueSuggestion['match'] | null = null;
    if (list === 'status') {
      match = HR_STATUSES.includes(String(v.match) as HrStatus) ? (String(v.match) as HrStatus) : null;
    } else if (LISTS.includes(list)) {
      const e = input.lists[list].find((x) => normalise(x.name) === normalise(String(v.match ?? '')));
      match = e ? { id: e.id, name: e.name } : null;
    }
    if (!match) continue;
    if (!values.has(k) || values.get(k)!.confidence < c) values.set(k, { list, value: original, match, confidence: c, reason: why(v.reason) });
  }
  return { fields: [...fields.values()], values: [...values.values()] };
}
