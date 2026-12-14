/**
 * Matching people and deciding each row's outcome (contract D2, D4). Pure:
 * the service loads the people and the existing imported completions, this
 * decides. Unit-tested without a database.
 */
import type { ParsedRow } from './history-parse';

export const OUTCOMES = ['ready', 'update', 'duplicate', 'unmatched', 'skipped', 'error'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Problems first in the preview sample, then what will change, then the rest. */
export const OUTCOME_ORDER: Record<Outcome, number> = { error: 0, unmatched: 1, skipped: 2, duplicate: 3, update: 4, ready: 5 };

export interface Person {
  id: number;
  email: string;
  employee_id: string | null;
  name: string | null;
}

export interface PersonIndex {
  byEmail: Map<string, Person>;
  /** Employee id (lower case) -> every person holding it in the organisation. */
  byEmployeeId: Map<string, Person[]>;
}

export function indexPeople(people: Person[]): PersonIndex {
  const byEmail = new Map<string, Person>();
  const byEmployeeId = new Map<string, Person[]>();
  for (const p of people) {
    byEmail.set(p.email.toLowerCase(), p);
    const e = p.employee_id?.trim().toLowerCase();
    if (e) byEmployeeId.set(e, [...(byEmployeeId.get(e) ?? []), p]);
  }
  return { byEmail, byEmployeeId };
}

export type Match = { person: Person } | { outcome: 'unmatched' | 'error'; reason: string };

/**
 * D2: by email first (case-insensitive), then by employee id (when the email
 * is absent or matches nobody, so someone whose address changed is still
 * found). An employee id held by two people is an error, never a guess.
 */
export function matchPerson(row: Pick<ParsedRow, 'email' | 'employeeId'>, people: PersonIndex): Match {
  if (row.email) {
    const p = people.byEmail.get(row.email);
    if (p) return { person: p };
  }
  if (row.employeeId) {
    const found = people.byEmployeeId.get(row.employeeId.toLowerCase()) ?? [];
    if (found.length === 1) return { person: found[0] };
    if (found.length > 1) return { outcome: 'error', reason: 'This employee id belongs to more than one person.' };
  }
  if (row.email && row.employeeId) return { outcome: 'unmatched', reason: 'No one in your organisation has this email address or employee id.' };
  if (row.email) return { outcome: 'unmatched', reason: 'No one in your organisation has this email address.' };
  return { outcome: 'unmatched', reason: 'No one in your organisation has this employee id.' };
}

export interface PlannedRow extends ParsedRow {
  userId: number | null;
  name: string | null;
  outcome: Outcome;
  reason: string | null;
}

/** `${userId}|${key}` -> the score already stored for that imported completion. */
export type Existing = Map<string, number | null>;

export const existingKey = (userId: number, key: string) => `${userId}|${key}`;

const better = (next: number | null, prev: number | null) => next !== null && (prev === null || next > prev);

/**
 * D4 outcome per row:
 *  - error / skipped from parsing, unmatched or error from matching;
 *  - a person + key already imported: `update` when this row's score is
 *    better (best kept), else `duplicate`;
 *  - the same person + key twice in the file: the best-scoring row (the
 *    first on a tie) goes ahead, the others are `duplicate`;
 *  - otherwise `ready`.
 */
export function planRows(rows: ParsedRow[], people: PersonIndex, existing: Existing): PlannedRow[] {
  const planned: PlannedRow[] = rows.map((r) => {
    const base: PlannedRow = { ...r, userId: null, name: null, outcome: 'ready', reason: null };
    if (r.problem?.outcome === 'error') return { ...base, outcome: 'error', reason: r.problem.reason };
    const match = r.email || r.employeeId ? matchPerson(r, people) : null;
    if (match && 'person' in match) {
      base.userId = match.person.id;
      base.name = match.person.name;
    }
    if (r.problem) return { ...base, outcome: r.problem.outcome, reason: r.problem.reason };
    if (!match || !('person' in match)) {
      return { ...base, outcome: match?.outcome ?? 'unmatched', reason: match?.reason ?? 'No person to match.' };
    }
    return base;
  });

  // The best row per person + key in this file.
  const lead = new Map<string, PlannedRow>();
  for (const p of planned) {
    if (p.outcome !== 'ready' || p.userId === null || !p.key) continue;
    const k = existingKey(p.userId, p.key);
    const cur = lead.get(k);
    if (!cur || better(p.score, cur.score)) lead.set(k, p);
  }
  for (const p of planned) {
    if (p.outcome !== 'ready' || p.userId === null || !p.key) continue;
    const k = existingKey(p.userId, p.key);
    const first = lead.get(k)!;
    if (first !== p) {
      p.outcome = 'duplicate';
      p.reason = `Same person, course and date as row ${first.rowNo}.`;
      continue;
    }
    if (existing.has(k)) {
      const prev = existing.get(k) ?? null;
      if (better(p.score, prev)) {
        p.outcome = 'update';
        p.reason = prev === null ? 'Already imported: the score will be added.' : `Already imported: the score will rise from ${prev} to ${p.score}.`;
      } else {
        p.outcome = 'duplicate';
        p.reason = 'Already imported.';
      }
    }
  }
  return planned;
}

export type Counts = { rows: number } & Record<'ready' | 'updates' | 'duplicates' | 'unmatched' | 'skipped' | 'errors', number>;

export function countOutcomes(rows: Array<{ outcome: Outcome }>): Counts {
  const c: Counts = { rows: rows.length, ready: 0, updates: 0, duplicates: 0, unmatched: 0, skipped: 0, errors: 0 };
  for (const r of rows) {
    if (r.outcome === 'ready') c.ready++;
    else if (r.outcome === 'update') c.updates++;
    else if (r.outcome === 'duplicate') c.duplicates++;
    else if (r.outcome === 'unmatched') c.unmatched++;
    else if (r.outcome === 'skipped') c.skipped++;
    else c.errors++;
  }
  return c;
}
