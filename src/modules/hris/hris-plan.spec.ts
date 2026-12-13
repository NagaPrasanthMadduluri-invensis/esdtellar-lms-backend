import { buildPlan, planCounts, type HubEmployee, type LmsPerson, type PlanInput } from './hris-plan';

const emp = (over: Partial<HubEmployee> & { id: string }): HubEmployee => ({
  first_name: 'Priya',
  last_name: 'Nair',
  work_email: `${over.id}@acme.test`,
  employment_status: 'ACTIVE',
  ...over,
});

const person = (over: Partial<LmsPerson> & { id: number }): LmsPerson => ({
  hub_id: null,
  email: `p${over.id}@acme.test`,
  first_name: 'Old',
  last_name: 'Name',
  department_id: null,
  location_id: null,
  job_role: null,
  employee_id: null,
  manager_id: null,
  is_active: true,
  locked: [],
  ...over,
});

const input = (over: Partial<PlanInput>): PlanInput => ({
  employees: [],
  people: [],
  departments: new Map(),
  locations: new Map(),
  departmentNames: new Map(),
  locationNames: new Map(),
  emailsElsewhere: new Set(),
  seatsRemaining: null,
  ...over,
});

describe('HR sync plan (hris-plan)', () => {
  it('names the person and the HR system when another HR record already holds their email', () => {
    const som = person({ id: 7, hub_id: 'bamboohr:42', email: 'som@acme.test', first_name: 'som', last_name: 'shekar', created_at: '2026-12-12T09:17:00Z' });
    const plan = buildPlan(input({
      employees: [emp({ id: 'breathe:1990162', work_email: 'som@acme.test' })],
      people: [som],
      hubSource: (h) => (h.startsWith('bamboohr:') ? 'BambooHR' : null),
    }));
    expect(plan.problems).toEqual([expect.objectContaining({
      hub_id: 'breathe:1990162',
      reason: 'som shekar is already in Spectra, imported from BambooHR on 12 Dec 2026. One person can be linked to only one HR system.',
    })]);
    // Without a known source or date it still reads plainly.
    const bare = buildPlan(input({ employees: [emp({ id: 'x:1', work_email: 'som@acme.test' })], people: [{ ...som, created_at: null }] }));
    expect(bare.problems[0].reason).toBe('som shekar is already in Spectra, imported from another HR system. One person can be linked to only one HR system.');
  });

  it('creates new people with their department, location, job and employee number', () => {
    const plan = buildPlan(input({
      employees: [emp({ id: 'h1', department_id: 'd1', location_id: 'l1', job_title: 'Analyst', employee_number: 'A-1' })],
      departments: new Map([['d1', { id: null, name: 'Finance' }]]),
      locations: new Map([['l1', { id: 7, name: 'Pune' }]]),
    }));
    expect(plan.create).toHaveLength(1);
    expect(plan.create[0]).toMatchObject({
      hub_id: 'h1', email: 'h1@acme.test', job_role: 'Analyst', employee_id: 'A-1',
      department: { id: null, name: 'Finance' }, location: { id: 7, name: 'Pune' },
    });
    expect(plan.new_departments).toEqual(['Finance']);
    expect(plan.new_locations).toEqual([]);
  });

  it('matches by hub id first, and links a person with no hub id by work email once', () => {
    const plan = buildPlan(input({
      employees: [emp({ id: 'h1', work_email: 'P1@acme.test' }), emp({ id: 'h2', work_email: 'linked@acme.test' })],
      people: [person({ id: 1 }), person({ id: 2, hub_id: 'h2', email: 'linked@acme.test', first_name: 'Priya', last_name: 'Nair' })],
    }));
    expect(plan.create).toHaveLength(0);
    const linked = plan.update.find((u) => u.user_id === 1)!;
    expect(linked.link).toBe(true);
    expect(linked.changes.map((c) => c.field)).toEqual(['first_name', 'last_name']);
    expect(plan.unchanged).toBe(1); // h2 already matches
  });

  it('never overwrites a field the Admin changed (locked), and reports it as kept', () => {
    const plan = buildPlan(input({
      employees: [emp({ id: 'h1', job_title: 'HR title', first_name: 'Priya' })],
      people: [person({ id: 1, hub_id: 'h1', email: 'h1@acme.test', first_name: 'Pri', last_name: 'Nair', job_role: 'Admin title', locked: ['job_role', 'first_name'] })],
    }));
    expect(plan.update).toHaveLength(0);
    expect(plan.unchanged).toBe(1);

    const plan2 = buildPlan(input({
      employees: [emp({ id: 'h1', job_title: 'HR title', last_name: 'New' })],
      people: [person({ id: 1, hub_id: 'h1', email: 'h1@acme.test', first_name: 'Priya', last_name: 'Nair', job_role: 'Admin title', locked: ['job_role'] })],
    }));
    expect(plan2.update[0].changes.map((c) => c.field)).toEqual(['last_name']);
    expect(plan2.update[0].kept).toEqual(['job_role']);
  });

  it('skips people not started yet (PENDING) and only reports leavers', () => {
    const plan = buildPlan(input({
      employees: [
        emp({ id: 'h1', employment_status: 'PENDING' }),
        emp({ id: 'h2', employment_status: 'INACTIVE' }),
        emp({ id: 'h3', remote_was_deleted: true }),
        emp({ id: 'h4', employment_status: 'LEAVE' }),
      ],
      people: [person({ id: 2, hub_id: 'h2' }), person({ id: 3, hub_id: 'h3', is_active: false })],
    }));
    expect(plan.skipped_pending.map((p) => p.email)).toEqual(['h1@acme.test']);
    // h2 is active here: listed. h3 is already inactive here: not listed.
    expect(plan.leavers.map((p) => p.user_id)).toEqual([2]);
    // LEAVE is synced like ACTIVE.
    expect(plan.create.map((c) => c.hub_id)).toEqual(['h4']);
  });

  it('creates up to the seat limit and lists the rest', () => {
    const plan = buildPlan(input({
      employees: [emp({ id: 'h1' }), emp({ id: 'h2' }), emp({ id: 'h3' })],
      seatsRemaining: 2,
    }));
    expect(plan.create).toHaveLength(2);
    expect(plan.no_seat.map((p) => p.email)).toEqual(['h3@acme.test']);
  });

  it('refuses emails it cannot use, with a reason', () => {
    const plan = buildPlan(input({
      employees: [
        emp({ id: 'h1', work_email: null }),
        emp({ id: 'h2', work_email: 'elsewhere@x.test' }),
        emp({ id: 'h3', work_email: 'dup@x.test' }),
        emp({ id: 'h4', work_email: 'dup@x.test' }),
        emp({ id: 'h5', work_email: 'taken@x.test' }),
      ],
      people: [person({ id: 9, hub_id: 'other', email: 'taken@x.test' })],
      emailsElsewhere: new Set(['elsewhere@x.test']),
    }));
    expect(plan.create.map((c) => c.hub_id)).toEqual(['h3']);
    expect(plan.problems).toHaveLength(4);
  });

  it('plans managers for creates and updates, and skips a locked manager', () => {
    const plan = buildPlan(input({
      employees: [
        emp({ id: 'boss' }),
        emp({ id: 'h1', manager_id: 'boss' }),
        emp({ id: 'h2', manager_id: 'boss' }),
      ],
      people: [
        person({ id: 1, hub_id: 'h1', first_name: 'Priya', last_name: 'Nair', email: 'h1@acme.test' }),
        person({ id: 2, hub_id: 'h2', first_name: 'Priya', last_name: 'Nair', email: 'h2@acme.test', locked: ['manager'] }),
      ],
    }));
    expect(plan.managers).toEqual(expect.arrayContaining([
      { hub_id: 'boss', manager_hub_id: null },
      { hub_id: 'h1', manager_hub_id: 'boss' },
    ]));
    expect(plan.managers.find((m) => m.hub_id === 'h2')).toBeUndefined();
    expect(plan.manager_changes).toEqual([{ name: 'Priya Nair', from: null, to: 'Priya Nair' }]);
    expect(planCounts(plan)).toMatchObject({ create: 1, manager_changes: 1 });
  });

  it('keeps the email when the HR address is taken by another account', () => {
    const plan = buildPlan(input({
      employees: [emp({ id: 'h1', work_email: 'taken@x.test', first_name: 'Old', last_name: 'Name' })],
      people: [person({ id: 1, hub_id: 'h1' }), person({ id: 2, email: 'taken@x.test' })],
    }));
    expect(plan.update[0].changes).toEqual([]);
    expect(plan.update[0].notes[0]).toMatch(/already used/);
  });
});
