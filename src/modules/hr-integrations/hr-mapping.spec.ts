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
  rec('1', { firstName: 'Asha', lastName: 'Rao', workEmail: 'asha@acme.test', department: 'engineering', location: 'Pune', jobTitle: 'Engineer', status: 'Active', supervisorEId: '2' }),
  rec('2', { firstName: 'Bina', lastName: 'Boss', workEmail: 'bina@acme.test', department: 'Engg Ops', location: 'Pune', jobTitle: 'Head', status: 'Active' }),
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
    expect(a.skipped).toEqual(expect.arrayContaining(['employee_id', 'job_level']));
  });

  it('a saved match to an entry that is no longer active counts as unmatched', () => {
    const a = run({ department: { 'engg ops': 99 } });
    expect(a.ready).toBe(false);
    expect(a.problems[0].field).toBe('department');
  });

  it('asks about an employment status it does not know', () => {
    const odd = [...people, rec('4', { firstName: 'C', lastName: 'D', workEmail: 'c@acme.test', jobTitle: 'Analyst', status: 'Sabbatical' })];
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

describe('data check: what is wrong with the HR data, and what to do (owner 2026-12-11)', () => {
  // Shaped like the real Breathe sandbox: department and job title empty, location as {id, name}.
  const person = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    data: { first_name: 'A', last_name: 'B', email: `${id}@x.test`, status: 'Current employee', 'location.id': 7, 'location.name': 'Pune', ...extra },
  });
  const records = [person('1'), person('2', { email: undefined }), person('3', { status: 'Former employee' })];
  for (const r of records) for (const k of Object.keys(r.data)) if (r.data[k as keyof typeof r.data] === undefined) delete (r.data as Record<string, unknown>)[k];
  const check = (choices: Record<string, string | null> = {}) => {
    const fields = fieldMatches(breathe, new Set(catalogue(records).map((c) => c.path)), choices);
    const a = analyse({ provider: breathe, records, fields, values: {}, lists: { department: [], location: [{ id: 1, name: 'Pune' }], job_level: [] } });
    return Object.fromEntries(a.health.map((h) => [h.key, h]));
  };

  it('says which fields Spectra needs, and counts only the people being imported', () => {
    const h = check();
    expect(h.first_name).toEqual(expect.objectContaining({ required: true, state: 'ok', people: 2, filled: 2 }));
    expect(h.email).toEqual(expect.objectContaining({ required: true, state: 'partly', filled: 1, message: '1 person of 2 has no work email.' }));
    expect(h.email.action).toContain('left out of the import');
    expect(h.location).toEqual(expect.objectContaining({ state: 'ok', from: 'location.name' }));
  });

  it('tells empty-in-HR apart from not-stored-at-all, with the next step', () => {
    const h = check();
    expect(h.department).toEqual(expect.objectContaining({ required: false, state: 'not_filled', message: "Breathe HR has a department field, but it's empty for all 2 people." }));
    const fields = fieldMatches(breathe, new Set(catalogue(records).map((c) => c.path)), {});
    const blocked = analyse({ provider: breathe, records, fields, values: {}, lists: { department: [], location: [{ id: 1, name: 'Pune' }], job_level: [] } });
    // Job role can be given per person in the review table, so an empty one in HR doesn't block matching.
    expect(blocked.ready).toBe(true);
    expect(blocked.skipped).toContain('job_role'); // and the import never clears it from HR
    const role = blocked.health.find((x) => x.key === 'job_role')!;
    expect(role).toEqual(expect.objectContaining({ required: true, blocking: false }));
    expect(role.action).toContain('review table');
    expect(h.department.action).toContain('Read again');
    // Job role is mandatory (owner 2026-12-11): empty in HR blocks the import, with the reason.
    expect(h.job_role).toEqual(expect.objectContaining({ required: true, state: 'not_filled' }));
    expect(h.job_role.action).toContain('review table');
    expect(h.job_level).toEqual(expect.objectContaining({ state: 'not_in_system', message: "Breathe HR doesn't store job level." }));
  });

  it('catches an internal ID chosen where a name is needed', () => {
    const h = check({ location: 'location.id' });
    expect(h.location.state).toBe('id_chosen');
    expect(h.location.action).toBe('Choose "location.name" for Location instead.');
  });
});

describe('a chosen field that cannot be right (real Breathe sandbox mapping, 2026-12-11)', () => {
  // The live sandbox person: no job title or department; person_type, hr and is_line_manager are filled.
  const rec = { id: '1', data: { first_name: 'J', last_name: 'S', email: 'e@x.test', person_type: 'Employee', hr: true, is_line_manager: false, join_date: '2024-01-02', status: 'Current employee', 'location.name': 'Sandbox' } };
  const run = (choices: Record<string, string | null>) => {
    const fields = fieldMatches(breathe, new Set(catalogue([rec]).map((c) => c.path)), choices);
    return analyse({ provider: breathe, records: [rec], fields, values: {}, lists: { department: [{ id: 1, name: 'Customer Support' }], location: [{ id: 2, name: 'Sandbox' }], job_level: [] } });
  };

  it('labels each HR field with what it holds', () => {
    const kinds = Object.fromEntries(catalogue([rec]).map((c) => [c.path, c.kind]));
    expect(kinds).toEqual(expect.objectContaining({ hr: 'yes/no', is_line_manager: 'yes/no', join_date: 'date', email: 'email', person_type: 'text' }));
  });

  it('says why, and what to do, for a yes/no department and manager and a worker-type job role', () => {
    const a = run({ job_role: 'person_type', department: 'hr', manager: 'is_line_manager' });
    const h = Object.fromEntries(a.health.map((x) => [x.key, x]));
    expect(h.department).toEqual(expect.objectContaining({ state: 'looks_wrong', message: '"hr" only holds yes/no values, so it can\'t be the department.' }));
    expect(h.manager.state).toBe('looks_wrong');
    expect(h.job_role).toEqual(expect.objectContaining({ required: true, state: 'looks_wrong' }));
    expect(h.job_role.message).toContain('kind of worker');
    expect(h.job_role.action).toContain('Spectra needs it');
    // A mandatory field, or a list field (its values could never match), that looks wrong blocks the import.
    expect(a.ready).toBe(false);
    expect(a.problems.map((p) => p.field).sort()).toEqual(['department', 'job_role']);
    expect(a.problems.find((p) => p.field === 'department')!.message).toContain('only holds yes/no values');
  });

  it('a date or number never passes as a name', () => {
    const h = Object.fromEntries(run({ job_role: 'join_date' }).health.map((x) => [x.key, x]));
    expect(h.job_role.message).toBe('"join_date" holds dates, so it can\'t be the job role.');
  });
});
