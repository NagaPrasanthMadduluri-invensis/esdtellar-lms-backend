/**
 * The HR sync PLAN: what a sync from the HRIS Hub would do to one
 * organization's people. Pure (no I/O), so preview and apply compute the same
 * thing and the rules are unit-tested without a database (hris-plan.spec.ts).
 *
 * Owner decisions, 2026-12-02 (specs/hris-sync.md):
 *  - match on `hub_id`; a person with none is linked by work email once;
 *  - HR wins EXCEPT on a field an Admin changed in the LMS (`locked`);
 *  - the sync never changes whether a person is active: HR leavers are only
 *    REPORTED ("Left in HR, still active here"), and an inactive LMS person
 *    is never switched back on;
 *  - people not yet started in HR (PENDING) are skipped;
 *  - new people are created up to the seat limit; the rest are listed.
 */

import { HRIS_FIELDS, type HrisField } from '@/common/hris-fields';

export { HRIS_FIELDS, type HrisField };

export function isHrisField(value: string): value is HrisField {
  return (HRIS_FIELDS as readonly string[]).includes(value);
}

/** One employee as the Hub's Unified API serves it (only what we read). */
export interface HubEmployee {
  id: string;
  remote_id?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  display_name?: string | null;
  work_email?: string | null;
  employee_number?: string | null;
  job_title?: string | null;
  department_id?: string | null;
  location_id?: string | null;
  /** Direct HR imports only (0120); the Hub sync never sends it. */
  job_level_id?: string | null;
  manager_id?: string | null;
  employment_status?: string | null;
  remote_was_deleted?: boolean;
}

/** One person already in the LMS organization. */
export interface LmsPerson {
  id: number;
  hub_id: string | null;
  email: string;
  first_name: string;
  last_name: string;
  department_id: number | null;
  location_id: number | null;
  job_level_id?: number | null;
  job_role: string | null;
  employee_id: string | null;
  manager_id: number | null;
  is_active: boolean;
  locked: string[];
  /** The person's portal role; only learners can be deactivated by an import. */
  role?: string;
  /** When the account was made: shown when another HR record already holds it. */
  created_at?: string | Date | null;
}

/** A department or location as it will be in the LMS. `id` null = to be created. */
export interface ListRef {
  id: number | null;
  name: string;
}

/** "som shekar is already in Spectra, imported from BambooHR on 12 Dec 2026. One person can be linked to only one HR system." */
export function alreadyLinked(person: LmsPerson, hubSource?: (hubId: string) => string | null): string {
  const who = `${person.first_name ?? ''} ${person.last_name ?? ''}`.trim() || person.email;
  const source = (person.hub_id && hubSource?.(person.hub_id)) || 'another HR system';
  const at = person.created_at ? new Date(person.created_at) : null;
  const on = at && !Number.isNaN(at.getTime())
    ? ` on ${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}`
    : '';
  return `${who} is already in Spectra, imported from ${source}${on}. One person can be linked to only one HR system.`;
}

export interface PlanInput {
  employees: HubEmployee[];
  people: LmsPerson[];
  /** Hub department id -> LMS entry. Missing = unknown to the Hub's list. */
  departments: Map<string, ListRef>;
  locations: Map<string, ListRef>;
  /** LMS department/location id -> name, for showing "from" values. */
  departmentNames: Map<number, string>;
  locationNames: Map<number, string>;
  /**
   * Lower-cased emails used by accounts OUTSIDE this organization. Emails are
   * unique across the whole platform, so such an address cannot be given to
   * anyone here.
   */
  emailsElsewhere: Set<string>;
  /** Seats left for new learners; null = no limit. */
  seatsRemaining: number | null;
  /**
   * Direct HR imports (0120): job levels, by the same rules as departments.
   * Absent (the Hub sync), job levels are not touched.
   */
  jobLevels?: Map<string, ListRef>;
  jobLevelNames?: Map<number, string>;
  /** Fields this import leaves alone (not matched to an HR field). */
  skip?: Set<string>;
  /**
   * Direct HR imports: a new person needs a job role too (owner, 2026-12-11:
   * "make the job role mandatory"). Existing people are never blocked by it.
   * Absent (the Hub sync), only name and email are needed.
   */
  requireJobRole?: boolean;
  /**
   * Names the HR system a person's hub id came from ("BambooHR"), so a clash
   * can say where they were imported from. Absent, or null, says "another HR system".
   */
  hubSource?: (hubId: string) => string | null;
}

export interface FieldChange {
  field: HrisField;
  from: string | null;
  to: string | null;
}

export interface PlannedCreate {
  hub_id: string;
  remote_id: string | null;
  first_name: string;
  last_name: string;
  email: string;
  employee_id: string | null;
  job_role: string | null;
  department: ListRef | null;
  location: ListRef | null;
  job_level?: ListRef | null;
  manager_hub_id: string | null;
}

export interface PlannedUpdate {
  user_id: number;
  hub_id: string;
  remote_id: string | null;
  name: string;
  email: string;
  /** True when this run links the person to HR for the first time (by email). */
  link: boolean;
  /** Field values to write (department/location carry the resolved entry). */
  set: {
    first_name?: string;
    last_name?: string;
    email?: string;
    department?: ListRef | null;
    location?: ListRef | null;
    job_level?: ListRef | null;
    job_role?: string | null;
    employee_id?: string | null;
  };
  changes: FieldChange[];
  /** Fields HR would change but an Admin changed in the LMS. */
  kept: HrisField[];
  notes: string[];
}

export interface PersonRef {
  name: string;
  email: string | null;
  reason?: string;
  user_id?: number;
  /** The HR record this is about, when there is one (the review table's row key). */
  hub_id?: string;
}

export interface HrisPlan {
  create: PlannedCreate[];
  update: PlannedUpdate[];
  unchanged: number;
  /** Who is already up to date (names for the review screen). */
  unchanged_people: PersonRef[];
  skipped_pending: PersonRef[];
  leavers: PersonRef[];
  no_seat: PersonRef[];
  problems: PersonRef[];
  new_departments: string[];
  new_locations: string[];
  /**
   * Hub employee id -> manager Hub id, for every person this run keeps in
   * step with HR (creates and updates whose manager is not locked). Applied
   * AFTER creates, so a manager created in this same run can be pointed at.
   */
  managers: { hub_id: string; manager_hub_id: string | null }[];
  /** Manager changes to show in the preview (resolved names). */
  manager_changes: { name: string; from: string | null; to: string | null }[];
}

function clean(value: string | null | undefined): string | null {
  const v = (value ?? '').trim();
  return v === '' ? null : v;
}

function nameOf(e: HubEmployee): string {
  const full = [clean(e.first_name), clean(e.last_name)].filter(Boolean).join(' ');
  return full || clean(e.display_name) || clean(e.work_email) || `HR record ${e.id}`;
}

function personName(p: Pick<LmsPerson, 'first_name' | 'last_name'>): string {
  return `${p.first_name} ${p.last_name}`.trim();
}

/** Has this employee left (INACTIVE, or deleted in the HR system)? */
function hasLeft(e: HubEmployee): boolean {
  if (e.remote_was_deleted) return true;
  return (e.employment_status ?? '').toUpperCase() === 'INACTIVE';
}

function isPending(e: HubEmployee): boolean {
  return (e.employment_status ?? '').toUpperCase() === 'PENDING';
}

export function buildPlan(input: PlanInput): HrisPlan {
  const plan: HrisPlan = {
    create: [],
    update: [],
    unchanged: 0,
    unchanged_people: [],
    skipped_pending: [],
    leavers: [],
    no_seat: [],
    problems: [],
    new_departments: [],
    new_locations: [],
    managers: [],
    manager_changes: [],
  };

  const byHub = new Map<string, LmsPerson>();
  const byEmail = new Map<string, LmsPerson>();
  for (const p of input.people) {
    if (p.hub_id) byHub.set(p.hub_id, p);
    byEmail.set(p.email.toLowerCase(), p);
  }

  // Which LMS person each Hub employee is (or will be), for the manager pass.
  const matchedByHub = new Map<string, LmsPerson>();
  const createdHubIds = new Set<string>();
  const createdNames = new Map<string, string>();
  const claimedEmails = new Set<string>();
  const claimedPeople = new Set<number>();
  const newDepartments = new Set<string>();
  const newLocations = new Set<string>();
  let seats = input.seatsRemaining;
  const skip = input.skip ?? new Set<string>();
  const useJobLevels = input.jobLevels !== undefined && !skip.has('job_level');

  for (const e of input.employees) {
    const name = nameOf(e);
    const email = clean(e.work_email)?.toLowerCase() ?? null;

    // Match: hub id first, then (once) by email to a person not yet linked.
    let person = byHub.get(e.id) ?? null;
    let link = false;
    if (!person && email) {
      const candidate = byEmail.get(email);
      if (candidate && !candidate.hub_id && !claimedPeople.has(candidate.id)) {
        person = candidate;
        link = true;
      }
    }

    if (hasLeft(e)) {
      if (person && person.is_active) {
        plan.leavers.push({ name: personName(person), email: person.email, user_id: person.id, hub_id: e.id });
      }
      continue;
    }
    // ACTIVE and LEAVE are synced. A status the Hub could not translate
    // (empty) is treated as active: leaving someone out of training because
    // HR data is incomplete is the worse mistake.
    if (isPending(e)) {
      plan.skipped_pending.push({ name, email, hub_id: e.id });
      continue;
    }

    const firstName = clean(e.first_name);
    const lastName = clean(e.last_name);
    const department = e.department_id ? input.departments.get(e.department_id) ?? null : null;
    const location = e.location_id ? input.locations.get(e.location_id) ?? null : null;
    const jobLevel = useJobLevels && e.job_level_id ? input.jobLevels!.get(e.job_level_id) ?? null : null;
    const jobRole = clean(e.job_title);
    const employeeId = clean(e.employee_number);

    if (person) {
      claimedPeople.add(person.id);
      matchedByHub.set(e.id, person);
      const locked = new Set(person.locked);
      const update: PlannedUpdate = {
        user_id: person.id,
        hub_id: e.id,
        remote_id: clean(e.remote_id),
        name: personName(person),
        email: person.email,
        link,
        set: {},
        changes: [],
        kept: [],
        notes: [],
      };
      const consider = <K extends keyof PlannedUpdate['set']>(
        field: HrisField,
        key: K,
        from: string | null,
        to: string | null,
        value: PlannedUpdate['set'][K],
        differs: boolean,
      ) => {
        if (!differs || skip.has(field)) return;
        if (locked.has(field)) {
          update.kept.push(field);
          return;
        }
        update.set[key] = value;
        update.changes.push({ field, from, to });
      };

      if (firstName) consider('first_name', 'first_name', person.first_name, firstName, firstName, firstName !== person.first_name);
      if (lastName) consider('last_name', 'last_name', person.last_name, lastName, lastName, lastName !== person.last_name);
      if (email && email !== person.email.toLowerCase()) {
        if (input.emailsElsewhere.has(email) || (byEmail.has(email) && byEmail.get(email)!.id !== person.id)) {
          update.notes.push(`HR work email ${email} is already used by another account, so the email was not changed.`);
        } else {
          consider('email', 'email', person.email, email, email, true);
        }
      }
      if (e.department_id === null || e.department_id === undefined || department) {
        const toName = department?.name ?? null;
        const differs = department ? department.id === null || department.id !== person.department_id : person.department_id !== null;
        consider('department', 'department', person.department_id ? input.departmentNames.get(person.department_id) ?? null : null, toName, department, differs);
      }
      if (e.location_id === null || e.location_id === undefined || location) {
        const toName = location?.name ?? null;
        const differs = location ? location.id === null || location.id !== person.location_id : person.location_id !== null;
        consider('location', 'location', person.location_id ? input.locationNames.get(person.location_id) ?? null : null, toName, location, differs);
      }
      if (useJobLevels && (e.job_level_id === null || e.job_level_id === undefined || jobLevel)) {
        const current = person.job_level_id ?? null;
        const differs = jobLevel ? jobLevel.id !== current : current !== null;
        consider('job_level', 'job_level', current ? input.jobLevelNames?.get(current) ?? null : null, jobLevel?.name ?? null, jobLevel, differs);
      }
      // Direct HR imports never clear a job role (it is mandatory there): an empty one in HR is left as it is.
      if (!(input.requireJobRole && !jobRole)) consider('job_role', 'job_role', person.job_role, jobRole, jobRole, jobRole !== (clean(person.job_role)));
      consider('employee_id', 'employee_id', person.employee_id, employeeId, employeeId, employeeId !== (clean(person.employee_id)));

      if (department?.id === null) newDepartments.add(department.name);
      if (location?.id === null) newLocations.add(location.name);
      if (email) claimedEmails.add(email);

      if (!locked.has('manager') && !skip.has('manager')) plan.managers.push({ hub_id: e.id, manager_hub_id: clean(e.manager_id) });

      if (update.link || update.changes.length > 0 || update.notes.length > 0) plan.update.push(update);
      else {
        plan.unchanged++;
        plan.unchanged_people.push({ hub_id: e.id, name: update.name, email: update.email, user_id: update.user_id, ...(update.kept.length ? { reason: `Kept your edits to ${update.kept.join(', ').replaceAll('_', ' ')}.` } : {}) });
      }
      continue;
    }

    // A new person.
    if (!email) {
      plan.problems.push({ hub_id: e.id, name, email: null, reason: 'No work email in HR, so no account can be created. Check the Hub key may read personal data.' });
      continue;
    }
    if (!firstName || !lastName) {
      plan.problems.push({ hub_id: e.id, name, email, reason: 'First or last name is missing in HR.' });
      continue;
    }
    if (input.requireJobRole && !jobRole) {
      plan.problems.push({ hub_id: e.id, name, email, reason: 'No job role in HR. Spectra needs one: fill it in the HR system, then read the employees again.' });
      continue;
    }
    if (claimedEmails.has(email)) {
      plan.problems.push({ hub_id: e.id, name, email, reason: 'Another HR record has the same work email.' });
      continue;
    }
    if (input.emailsElsewhere.has(email)) {
      plan.problems.push({ hub_id: e.id, name, email, reason: 'This email is already used by an account in another organization.' });
      continue;
    }
    if (byEmail.has(email)) {
      plan.problems.push({ hub_id: e.id, name, email, reason: alreadyLinked(byEmail.get(email)!, input.hubSource) });
      continue;
    }
    if (seats !== null && seats <= 0) {
      plan.no_seat.push({ name, email, hub_id: e.id });
      continue;
    }
    if (seats !== null) seats--;

    claimedEmails.add(email);
    createdHubIds.add(e.id);
    createdNames.set(e.id, `${firstName} ${lastName}`);
    if (department?.id === null) newDepartments.add(department.name);
    if (location?.id === null) newLocations.add(location.name);
    plan.create.push({
      hub_id: e.id,
      remote_id: clean(e.remote_id),
      first_name: firstName,
      last_name: lastName,
      email,
      employee_id: employeeId,
      job_role: jobRole,
      department,
      location,
      ...(useJobLevels ? { job_level: jobLevel } : {}),
      manager_hub_id: clean(e.manager_id),
    });
    if (!skip.has('manager')) plan.managers.push({ hub_id: e.id, manager_hub_id: clean(e.manager_id) });
  }

  // Manager changes, for the preview. A manager who is not (and will not be)
  // in the LMS leaves an existing person's manager as it is.
  const peopleById = new Map(input.people.map((p) => [p.id, p]));
  const managerName = (hubId: string | null): string | null => {
    if (!hubId) return null;
    const p = matchedByHub.get(hubId) ?? byHub.get(hubId);
    if (p) return personName(p);
    return createdNames.get(hubId) ?? null;
  };
  for (const m of plan.managers) {
    const existing = matchedByHub.get(m.hub_id);
    if (!existing) continue; // a new person: shown in the create list
    const resolvable = m.manager_hub_id === null || managerName(m.manager_hub_id) !== null;
    if (!resolvable) continue;
    const current = existing.manager_id ? peopleById.get(existing.manager_id) : undefined;
    const target = m.manager_hub_id ? matchedByHub.get(m.manager_hub_id) ?? byHub.get(m.manager_hub_id) : undefined;
    const same = m.manager_hub_id === null
      ? existing.manager_id === null
      : !!target && target.id === existing.manager_id;
    if (same || m.manager_hub_id === m.hub_id) continue;
    plan.manager_changes.push({
      name: personName(existing),
      from: current ? personName(current) : null,
      to: managerName(m.manager_hub_id),
    });
  }

  plan.new_departments = [...newDepartments].sort((a, b) => a.localeCompare(b));
  plan.new_locations = [...newLocations].sort((a, b) => a.localeCompare(b));
  return plan;
}

/** The short counts shown on the screen and saved as the last sync summary. */
export function planCounts(plan: HrisPlan) {
  return {
    create: plan.create.length,
    update: plan.update.length,
    unchanged: plan.unchanged,
    manager_changes: plan.manager_changes.length,
    skipped_pending: plan.skipped_pending.length,
    leavers: plan.leavers.length,
    no_seat: plan.no_seat.length,
    problems: plan.problems.length,
    new_departments: plan.new_departments.length,
    new_locations: plan.new_locations.length,
  };
}
