import { analyse, catalogue, fieldMatches, maskValue, withoutSensitive } from './hr-mapping';
import { bamboohr } from './providers/bamboohr';
import { breathe } from './providers/breathe';
import { cleanSubdomain, flattenRecord, type HrRecord } from './providers';

const lists = {
  department: [{ id: 1, name: 'Engineering' }, { id: 2, name: 'Sales' }],
  location: [{ id: 10, name: 'Pune' }],
  job_level: [{ id: 20, name: 'Senior' }],
};

const rec = (id: string, data: Record<string, unknown>): HrRecord => ({ id, data });

const people: HrRecord[] = [
  rec('1', { firstName: 'Asha', lastName: 'Rao', workEmail: 'asha@acme.test', department: 'engineering', location: 'Pune', status: 'Active', supervisorEId: '2' }),
  rec('2', { firstName: 'Bina', lastName: 'Boss', workEmail: 'bina@acme.test', department: 'Engg Ops', location: 'Pune', status: 'Active' }),
  rec('3', { firstName: 'Old', lastName: 'Timer', workEmail: 'old@acme.test', department: 'Closed Dept', status: 'Inactive' }),
];

function run(values = {}, saved = {}) {
  const paths = new Set(catalogue(people).map((c) => c.path));
  const fields = fieldMatches(bamboohr, paths, saved);
  return analyse({ provider: bamboohr, records: people, fields, values, lists });
}

describe('HR field and value matching (0120)', () => {
  it('starts from the provider template, only for fields the HR system sends', () => {
    const paths = new Set(catalogue(people).map((c) => c.path));
    const fields = fieldMatches(bamboohr, paths, {});
    const by = Object.fromEntries(fields.map((f) => [f.key, f]));
    expect(by.first_name).toEqual({ key: 'first_name', from: 'firstName', origin: 'template' });
    expect(by.manager.from).toBe('supervisorEId');
    expect(by.employee_id).toEqual({ key: 'employee_id', from: null, origin: 'none' }); // not sent
  });

  it('blocks on a department the organization does not have, naming it and how many people have it; leavers do not count', () => {
    const a = run();
    expect(a.ready).toBe(false);
    expect(a.problems).toHaveLength(1);
    expect(a.problems[0]).toEqual(expect.objectContaining({ field: 'department', value: 'Engg Ops', count: 1 }));
    expect(a.problems[0].message).toMatch(/isn't in your organization/);
    // Same name, any case: matched automatically.
    expect(a.values.department.find((v) => v.value === 'engineering')).toEqual(expect.objectContaining({ match: { id: 1, name: 'Engineering' }, origin: 'auto' }));
    // "Closed Dept" belongs only to someone who left: not asked about.
    expect(a.values.department.map((v) => v.value)).not.toContain('Closed Dept');
    expect(a.employees).toEqual([]);
  });

  it('is ready once every value is matched, and builds the plan records with provider-prefixed HR ids', () => {
    const a = run({ department: { 'engg ops': 1 } });
    expect(a.problems).toEqual([]);
    expect(a.ready).toBe(true);
    const asha = a.employees.find((e) => e.remote_id === '1')!;
    expect(asha).toEqual(expect.objectContaining({ id: 'bamboohr:1', department_id: '1', location_id: '10', manager_id: 'bamboohr:2', employment_status: 'ACTIVE', job_level_id: null }));
    expect(a.employees.find((e) => e.remote_id === '3')!.employment_status).toBe('INACTIVE');
    // Not matched to an HR field: left alone by the import.
    expect(a.skipped).toEqual(expect.arrayContaining(['employee_id', 'job_level', 'job_role']));
  });

  it('a saved match to an entry that is no longer active counts as unmatched', () => {
    const a = run({ department: { 'engg ops': 99 } });
    expect(a.ready).toBe(false);
    expect(a.problems[0].field).toBe('department');
  });

  it('asks about an employment status it does not know', () => {
    const odd = [...people, rec('4', { firstName: 'C', lastName: 'D', workEmail: 'c@acme.test', status: 'Sabbatical' })];
    const paths = new Set(catalogue(odd).map((c) => c.path));
    const a = analyse({ provider: bamboohr, records: odd, fields: fieldMatches(bamboohr, paths, {}), values: { department: { 'engg ops': 1 } }, lists });
    expect(a.problems).toEqual([expect.objectContaining({ field: 'status', value: 'Sabbatical', count: 1 })]);
    const fixed = analyse({ provider: bamboohr, records: odd, fields: fieldMatches(bamboohr, paths, {}), values: { department: { 'engg ops': 1 }, status: { sabbatical: 'LEAVE' } }, lists });
    expect(fixed.ready).toBe(true);
  });

  it('requires first name, last name and work email', () => {
    const a = run({ department: { 'engg ops': 1 } }, { email: null });
    expect(a.ready).toBe(false);
    expect(a.problems).toEqual([expect.objectContaining({ field: 'email' })]);
  });

  it('never shows a real value: examples are masked shapes', () => {
    expect(maskValue('asha@acme.test')).toBe('a***@acme.test');
    expect(maskValue('Priya')).toBe('P•••• (5 letters)');
    expect(maskValue('1990-05-12')).toBe('9999-99-99');
    const cat = catalogue(people);
    expect(JSON.stringify(cat)).not.toMatch(/Asha|Rao|asha@/);
  });

  it('drops sensitive HR fields as soon as they are read', () => {
    const [r] = withoutSensitive([rec('1', { firstName: 'A', ssn: '123', dateOfBirth: '1990-01-01', payRate: '10', 'bank.iban': 'X', gender: 'F', 'department.name': 'Sales' })]);
    expect(Object.keys(r.data).sort()).toEqual(['department.name', 'firstName']);
  });

  it('flattens nested HR objects into paths (Breathe department.name)', () => {
    const flat = flattenRecord({ id: 5, department: { id: 9, name: 'Sales' }, tags: ['a'], empty: '' });
    expect(flat).toEqual({ id: 5, 'department.id': 9, 'department.name': 'Sales' });
    expect(breathe.template.department).toContain('department.name');
  });

  it('accepts only a plain subdomain', () => {
    expect(cleanSubdomain('https://Acme.bamboohr.com/home', 'bamboohr.com')).toBe('acme');
    expect(cleanSubdomain('acme', 'bamboohr.com')).toBe('acme');
    expect(cleanSubdomain('evil.com#', 'bamboohr.com')).toBeNull();
    expect(cleanSubdomain('a b', 'workable.com')).toBeNull();
    expect(cleanSubdomain('', 'workable.com')).toBeNull();
  });
});
