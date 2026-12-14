import { parseRow, type RowContext } from './history-parse';
import { countOutcomes, existingKey, indexPeople, matchPerson, planRows, type Person } from './history-plan';

const ctx: RowContext = { dateFormat: 'DMY', defaultHours: 0, sourceName: 'Legacy LMS', today: '2026-12-14', scoreIsFraction: false };
const people: Person[] = [
  { id: 1, email: 'priya@x.test', employee_id: 'E1', name: 'Priya Sharma' },
  { id: 2, email: 'old.address@x.test', employee_id: 'E2', name: 'Ravi K' },
  { id: 3, email: 'twin.a@x.test', employee_id: 'DUP', name: 'Twin A' },
  { id: 4, email: 'twin.b@x.test', employee_id: 'dup', name: 'Twin B' },
];
const idx = indexPeople(people);
const p = (rowNo: number, over: Record<string, string>) =>
  parseRow(rowNo, { email: 'priya@x.test', course: 'Fire Safety', completed_on: '2025-03-04', ...over }, ctx);

describe('matchPerson (D2)', () => {
  it('email first, case-insensitive; then employee id (an address that changed); never a guess', () => {
    expect(matchPerson({ email: 'priya@x.test', employeeId: null }, idx)).toEqual({ person: people[0] });
    expect(matchPerson({ email: 'new.address@x.test', employeeId: 'e2' }, idx)).toEqual({ person: people[1] });
    expect(matchPerson({ email: null, employeeId: 'E1' }, idx)).toEqual({ person: people[0] });
    expect(matchPerson({ email: null, employeeId: 'DUP' }, idx)).toEqual({ outcome: 'error', reason: 'This employee id belongs to more than one person.' });
    expect(matchPerson({ email: 'ghost@x.test', employeeId: null }, idx)).toMatchObject({ outcome: 'unmatched' });
    expect(matchPerson({ email: null, employeeId: 'E9' }, idx)).toMatchObject({ outcome: 'unmatched' });
  });
});

describe('planRows (D4 outcomes)', () => {
  it('ready, unmatched, error, skipped, and the matched name', () => {
    const planned = planRows([
      p(2, {}),
      p(3, { email: 'ghost@x.test' }),
      p(4, { completed_on: 'nope' }),
      p(5, { status: 'failed' }),
    ], idx, new Map());
    expect(planned.map((r) => [r.rowNo, r.outcome, r.userId])).toEqual([[2, 'ready', 1], [3, 'unmatched', null], [4, 'error', null], [5, 'skipped', 1]]);
    expect(planned[0].name).toBe('Priya Sharma');
    expect(countOutcomes(planned)).toEqual({ rows: 4, ready: 1, updates: 0, duplicates: 0, unmatched: 1, skipped: 1, errors: 1 });
  });

  it('already imported: a better score is an update, the same or worse (or none) a duplicate', () => {
    const key = p(2, {}).key!;
    const other = p(2, { course: 'Other' }).key!;
    const third = p(2, { course: 'Third' }).key!;
    const existing = new Map([[existingKey(1, key), 70], [existingKey(1, other), 90], [existingKey(1, third), null]]);
    const planned = planRows([p(2, { score: '85' }), p(3, { course: 'Other', score: '80' }), p(4, { course: 'Third', score: '' }), p(5, { course: 'third', completed_on: '04/03/2025', score: '60', provider: '' })], idx, existing);
    expect(planned.map((r) => r.outcome)).toEqual(['update', 'duplicate', 'duplicate', 'update']);
    expect(planned[0].reason).toBe('Already imported: the score will rise from 70 to 85.');
    expect(planned[3].reason).toBe('Already imported: the score will be added.');
  });

  it('the same person, course and day twice in one file: the best score goes ahead, the rest are duplicates', () => {
    const planned = planRows([p(2, { score: '60' }), p(3, { score: '90', course: 'FIRE  safety' }), p(4, { score: '90' }), p(5, { email: 'old.address@x.test' })], idx, new Map());
    expect(planned.map((r) => r.outcome)).toEqual(['duplicate', 'ready', 'duplicate', 'ready']);
    expect(planned[0].reason).toBe('Same person, course and date as row 3.');
  });

  it('importing the same rows again plans nothing new (idempotent)', () => {
    const first = planRows([p(2, { score: '80' }), p(3, { course: 'Excel' })], idx, new Map());
    const stored = new Map(first.map((r) => [existingKey(r.userId!, r.key!), r.score] as [string, number | null]));
    const again = planRows([p(2, { score: '80' }), p(3, { course: 'Excel' })], idx, stored);
    expect(countOutcomes(again)).toMatchObject({ ready: 0, updates: 0, duplicates: 2 });
  });
});
