import {
  ConflictException, Injectable, UnprocessableEntityException,
} from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';

import { OrgOptionsRepository } from './org-options.repository';
import type {
  SetDepartmentsDto, SetJobLevelsDto, SetLocationsDto,
} from './dto/org-options.dto';

/**
 * What a new tenant starts with, so its admin is never handed an empty
 * dropdown on the first learner they onboard.
 *
 * This is the old `common/workforce.ts` constant in its last role: not a rule
 * any more, just a sensible opening position the platform admin can edit.
 * Branch locations get NO default — Edstellar cannot guess where a customer's
 * offices are, and a wrong guess is worse than an empty list the onboarding
 * form actively asks them to fill.
 */
export const DEFAULT_JOB_LEVELS = [
  'Executive', 'Senior', 'Manager', 'Mid', 'Junior', 'Intern',
];

/**
 * Every new tenant's departments: the ten the Add User form offered as a
 * constant before departments had ids (0079). Edstellar edits them per tenant
 * from the Workforce lists like any other entry.
 */
export const DEFAULT_DEPARTMENTS = [
  'Sales', 'HR', 'Technology', 'Finance', 'Marketing',
  'Operations', 'Legal', 'Customer Support', 'Product', 'Design',
];

/** A list entry a person can point at: the id is the link, the name is the copy. */
export interface OptionRef {
  id: number;
  name: string;
}

type OptionField = 'location' | 'department' | 'job_level';

@Injectable()
export class OrgOptionsService {
  constructor(private readonly repository: OrgOptionsRepository) {}

  /** Everything a form needs, in one call. */
  async optionsFor(organizationId: number, activeOnly = true) {
    const [locations, departments, jobLevels] = await Promise.all([
      this.repository.listLocations(organizationId, activeOnly),
      this.repository.listDepartments(organizationId, activeOnly),
      this.repository.listJobLevels(organizationId, activeOnly),
    ]);
    return {
      locations: locations.map((l) => ({
        id: l.id,
        name: l.name,
        country_code: l.country_code ?? null,
        country_name: l.country_name ?? null,
        state_name: l.state_name ?? null,
        is_active: l.is_active === 1,
      })),
      departments: departments.map((d) => ({
        id: d.id,
        name: d.name,
        is_active: d.is_active === 1,
      })),
      job_levels: jobLevels.map((j) => ({
        id: j.id,
        name: j.name,
        is_active: j.is_active === 1,
      })),
    };
  }

  /** The tenant's own, active only — what its forms may offer. */
  async forScope(scope: OrgScope) {
    return this.optionsFor(scope.organizationId, true);
  }

  async setLocations(organizationId: number, dto: SetLocationsDto) {
    await this.repository.replaceLocations(
      organizationId,
      // De-duplicated case-insensitively before it reaches the unique index,
      // so a form that offers "Pune" twice is a no-op rather than a 500.
      dedupe(dto.locations.map((l) => l.name)).map((name) => {
        const src = dto.locations.find(
          (l) => l.name.toLowerCase() === name.toLowerCase(),
        )!;
        return {
          name: src.name,
          countryCode: src.country_code ?? null,
          countryName: src.country_name ?? null,
          stateName: src.state_name ?? null,
        };
      }),
    );
    return this.optionsFor(organizationId, false);
  }

  /**
   * Replace the job levels, keeping ids, in the order given (that order is
   * the rank the pickers show). An entry with an `id` is an existing level
   * (renamed if its name changed); a bare name or one without an id is new,
   * unless it is spelled like an existing record, which it then is. Same
   * rules as `setDepartments`, except that a repeated bare name is dropped
   * silently, as this endpoint always did for the clients that send names.
   */
  async setJobLevels(organizationId: number, dto: SetJobLevelsDto) {
    const current = await this.repository.listJobLevels(organizationId, false);
    const byId = new Map(current.map((j) => [j.id, j]));

    const entries = dto.job_levels.map((raw) => (typeof raw === 'string' ? { name: raw } : raw));
    // A record named by id here is taken; a bare name spelled like it (e.g.
    // the old name of a level being renamed) is then a NEW level.
    const claimed = new Set(entries.map((e) => e.id).filter((i): i is number => typeof i === 'number'));

    const kept = new Map<string, number | null>();
    const seenIds = new Set<number>();
    const items: { id: number | null; name: string }[] = [];
    for (const entry of entries) {
      const name = String(entry.name ?? '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      const id = entry.id ?? null;

      if (id !== null) {
        // Another organization's id is simply not one of ours (as departments).
        if (!byId.has(id)) {
          throw new UnprocessableEntityException(`Unknown job level id ${id}`);
        }
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      if (kept.has(key)) {
        // Two different records cannot both take one name; a repeat is a no-op.
        const first = kept.get(key);
        if (id !== null && first !== null && first !== id) {
          throw new ConflictException(`"${name}" is listed twice`);
        }
        if (id !== null && first === null) {
          // The bare name came first; the record named by id is that entry.
          const it = items.find((i) => i.id === null && i.name.toLowerCase() === key)!;
          it.id = id;
          kept.set(key, id);
        }
        continue;
      }

      const existing = id === null
        ? current.find((j) => j.name.toLowerCase() === key && !claimed.has(j.id))
        : undefined;
      const resolvedId = existing?.id ?? id;
      kept.set(key, resolvedId);
      items.push({ id: resolvedId, name: existing?.name ?? name });
    }

    // Renaming onto the name of a level outside this set would collide with
    // it in the unique index: that one should be restored instead.
    const keptIds = new Set(items.map((i) => i.id).filter((i) => i !== null));
    for (const it of items) {
      const clash = current.find(
        (j) => j.name.toLowerCase() === it.name.toLowerCase()
          && j.id !== it.id && !keptIds.has(j.id),
      );
      if (clash) {
        throw new ConflictException(
          `Another job level is already called "${it.name}". Restore that one instead of renaming this one to it.`,
        );
      }
    }

    try {
      await this.repository.replaceJobLevels(organizationId, items);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Two job levels would have the same name. Save the renames one at a time.');
      }
      throw error;
    }
    return this.optionsFor(organizationId, false);
  }

  /**
   * Replace the departments, keeping ids. An entry with an `id` is an
   * existing department (renamed if its name changed); one without is new.
   * See `replaceDepartments` for why a rename must keep the id.
   */
  async setDepartments(organizationId: number, dto: SetDepartmentsDto) {
    const current = await this.repository.listDepartments(organizationId, false);
    const byId = new Map(current.map((d) => [d.id, d]));

    const seenNames = new Set<string>();
    const seenIds = new Set<number>();
    const items: { id: number | null; name: string }[] = [];
    for (const entry of dto.departments) {
      const name = entry.name.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      const id = entry.id ?? null;

      if (id !== null) {
        // Another organization's id is simply not one of ours: same answer
        // as an id that does not exist, so nothing about it leaks.
        if (!byId.has(id)) {
          throw new UnprocessableEntityException(`Unknown department id ${id}`);
        }
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      if (seenNames.has(key)) {
        throw new ConflictException(`"${name}" is listed twice`);
      }
      seenNames.add(key);

      // A NEW entry spelled like an existing record is that record, so the
      // id is reused rather than a second row attempted.
      const existing = id === null
        ? current.find((d) => d.name.toLowerCase() === key)
        : undefined;
      items.push({ id: existing?.id ?? id, name: existing?.name ?? name });
    }

    // Renaming onto the name of a department that is not in this set
    // (retired, or removed by this save) would collide with it in the unique
    // index: that one should be restored instead.
    const keptIds = new Set(items.map((i) => i.id).filter((i) => i !== null));
    for (const it of items) {
      const clash = current.find(
        (d) => d.name.toLowerCase() === it.name.toLowerCase()
          && d.id !== it.id && !keptIds.has(d.id),
      );
      if (clash) {
        throw new ConflictException(
          `Another department is already called "${it.name}". Restore that one instead of renaming this one to it.`,
        );
      }
    }

    try {
      await this.repository.replaceDepartments(organizationId, items);
    } catch (error) {
      // Two entries swapping names in one save can still meet in the unique
      // index mid-statement. Rare, and a second save in two steps works.
      if (isUniqueViolation(error)) {
        throw new ConflictException('Two departments would have the same name. Save the renames one at a time.');
      }
      throw error;
    }
    return this.optionsFor(organizationId, false);
  }

  /** Called when a tenant is created. */
  async seedDefaults(organizationId: number) {
    await Promise.all([
      this.repository.seedJobLevels(organizationId, DEFAULT_JOB_LEVELS),
      this.repository.seedDepartments(organizationId, DEFAULT_DEPARTMENTS),
    ]);
  }

  /* ── Validation, replacing the old `@IsIn` on a constant ───────────────
   *
   * This moved from the DTO to the service on purpose. `@IsIn` compares
   * against a value known at import time; the valid set is now a per-tenant
   * query, which a decorator cannot do. The API is still what enforces it —
   * the check simply had to move to the layer that can see the organization
   * (§3: business rules are the service's).
   */

  /**
   * Is this a branch location this organization actually offers? Returns the
   * entry, so the caller stores its id and the list's spelling together.
   */
  async assertLocation(
    organizationId: number,
    value: string | null | undefined,
  ): Promise<OptionRef | null> {
    if (isBlank(value)) return null;
    const rows = await this.repository.listLocations(organizationId, true);
    return match(value, rows, 'location');
  }

  /** Same, for a Department (0079). */
  async assertDepartment(
    organizationId: number,
    value: string | null | undefined,
  ): Promise<OptionRef | null> {
    if (isBlank(value)) return null;
    const rows = await this.repository.listDepartments(organizationId, true);
    return match(value, rows, 'department');
  }

  /** Same, for a Job level (0103). */
  async assertJobLevel(
    organizationId: number,
    value: string | null | undefined,
  ): Promise<OptionRef | null> {
    if (isBlank(value)) return null;
    const rows = await this.repository.listJobLevels(organizationId, true);
    return match(value, rows, 'job_level');
  }

  /**
   * Both validators, resolved ONCE, for a caller with many rows to check.
   *
   * `assertLocation` and `assertJobLevel` each run a query, and each
   * returns THE SAME LIST for every row of one import — so a 500-row bulk
   * upload was fetching the identical two lists a thousand times between
   * them. That is the N+1 §7.1 forbids, and `bulkCreate`'s "deliberately
   * row-at-a-time" licence does not cover it: that licence is about
   * REPORTING a bad row without rejecting the file, which costs nothing
   * per-row here, and says nothing about re-reading a constant set.
   *
   * The returned functions apply exactly the same rule as the single-row
   * asserters — same case-insensitive match, same list-casing on the way
   * out, same `OptionNotOfferedError` with the same valid values — because
   * they share `match()` below rather than restating it. A second copy of
   * the matching rule in the importer is how a bulk upload comes to accept
   * a spelling the form refuses.
   */
  async optionCheckers(organizationId: number): Promise<{
    location: (value: string | null | undefined) => OptionRef | null;
    department: (value: string | null | undefined) => OptionRef | null;
    jobLevel: (value: string | null | undefined) => OptionRef | null;
  }> {
    const [locations, departments, jobLevels] = await Promise.all([
      this.repository.listLocations(organizationId, true),
      this.repository.listDepartments(organizationId, true),
      this.repository.listJobLevels(organizationId, true),
    ]);
    return {
      location: (value) => match(value, locations, 'location'),
      department: (value) => match(value, departments, 'department'),
      jobLevel: (value) => match(value, jobLevels, 'job_level'),
    };
  }
}

/** Postgres unique_violation, raw or wrapped by the driver. */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string })?.code === '23505'
    || (error as { cause?: { code?: string } })?.cause?.code === '23505';
}

function isBlank(value: string | null | undefined): boolean {
  return value === undefined || value === null || String(value).trim() === '';
}

/**
 * The matching rule itself, in ONE place.
 *
 * Shared by the single-row asserters and by the batched `optionCheckers`,
 * so a bulk import can never accept a spelling the admin form refuses.
 *
 * Matched case-insensitively but returned in the LIST's casing, so the
 * column holds one spelling of each value no matter what a bulk import
 * typed — that is the whole reason these are closed lists (§10.3.1.1).
 */
function match(
  value: string | null | undefined,
  rows: { id: number; name: string }[],
  field: OptionField,
): OptionRef | null {
  if (isBlank(value)) return null;

  const hit = rows.find(
    (r) => r.name.toLowerCase() === String(value).trim().toLowerCase(),
  );
  if (hit) return { id: hit.id, name: hit.name };

  throw new OptionNotOfferedError(field, rows.map((r) => r.name));
}

/**
 * Thrown by the service, translated to a 422 by whichever caller knows the
 * HTTP shape. A repository never throws HTTP (§3.1) and neither should this —
 * the bulk importer wants to report it per row, not fail the request.
 */
const FIELD_LABELS: Record<OptionField, { one: string; many: string }> = {
  location: { one: 'Location', many: 'branch locations' },
  department: { one: 'Department', many: 'departments' },
  job_level: { one: 'Job level', many: 'job levels' },
};

export class OptionNotOfferedError extends Error {
  constructor(
    readonly field: OptionField,
    readonly valid: string[],
  ) {
    super(
      valid.length === 0
        ? `No ${FIELD_LABELS[field].many} have been set up for this organization yet. Ask Edstellar to add them.`
        : `${FIELD_LABELS[field].one} must be one of: ${valid.join(', ')}`,
    );
  }
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const key = v.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(v.trim());
  }
  return out;
}
