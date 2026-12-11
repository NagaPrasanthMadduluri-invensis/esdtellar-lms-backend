import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';

export interface OptionRow {
  id: number;
  name: string;
  sort_order: number;
  is_active: number;
  country_code?: string | null;
  country_name?: string | null;
  state_name?: string | null;
}

/**
 * Branch locations, departments and job levels, per organization.
 *
 * Raw SQL throughout so the whole file speaks snake_case — no casing seam of
 * the kind §10.10 records seven times.
 *
 * Every method takes `organizationId` explicitly rather than an `OrgScope`:
 * the platform routes act on a tenant named in the path (a delegated write,
 * §5.2.1) while the tenant route acts on its own scope, and passing the bare
 * id makes the caller state which it is. The guard on each controller is what
 * decides whether that id may be anything other than the caller's own.
 */
@Injectable()
export class OrgOptionsRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  async listLocations(organizationId: number, activeOnly: boolean) {
    return this.db.all<OptionRow>(sql`
      SELECT id, name, country_code, country_name, state_name, sort_order, is_active
        FROM organization_locations
       WHERE organization_id = ${organizationId}
         ${activeOnly ? sql`AND is_active = 1` : sql``}
       ORDER BY sort_order, lower(name)
    `);
  }

  /** Alphabetical: unlike job levels, a department list has no rank. */
  async listDepartments(organizationId: number, activeOnly: boolean) {
    return this.db.all<OptionRow>(sql`
      SELECT id, name, 0 AS sort_order, is_active
        FROM organization_departments
       WHERE organization_id = ${organizationId}
         ${activeOnly ? sql`AND is_active = 1` : sql``}
       ORDER BY lower(name)
    `);
  }

  async listJobLevels(organizationId: number, activeOnly: boolean) {
    return this.db.all<OptionRow>(sql`
      SELECT id, name, sort_order, is_active
        FROM organization_job_levels
       WHERE organization_id = ${organizationId}
         ${activeOnly ? sql`AND is_active = 1` : sql``}
       ORDER BY sort_order, lower(name)
    `);
  }

  /**
   * Replace an organization's branch locations with exactly this set.
   *
   * A REPLACE rather than a diff, and the distinction matters: removal is a
   * deactivation, never a delete. A location no longer offered still names
   * where somebody worked, and `users.location` holds that text with no
   * foreign key to protect it (see `0031`) — so deleting the row would leave
   * a value nothing could explain. Anything absent from the new set is simply
   * marked inactive and stops appearing in pickers.
   */
  async replaceLocations(
    organizationId: number,
    items: {
      name: string;
      countryCode?: string | null;
      countryName?: string | null;
      stateName?: string | null;
    }[],
  ): Promise<void> {
    await this.db.run(sql`
      UPDATE organization_locations SET is_active = 0
       WHERE organization_id = ${organizationId}
    `);
    if (items.length === 0) return;

    // One multi-row upsert, never one statement per branch (§7.1).
    const values = items.map(
      (it, i) => sql`(${organizationId}, ${it.name}, ${it.countryCode ?? null},
                      ${it.countryName ?? null}, ${it.stateName ?? null}, ${i}, 1)`,
    );
    await this.db.run(sql`
      INSERT INTO organization_locations
        (organization_id, name, country_code, country_name, state_name, sort_order, is_active)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT (organization_id, lower(name)) DO UPDATE
        SET is_active    = 1,
            sort_order   = EXCLUDED.sort_order,
            country_code = EXCLUDED.country_code,
            country_name = EXCLUDED.country_name,
            state_name   = EXCLUDED.state_name
    `);
  }

  /**
   * Replace an organization's job levels with exactly this set, by id, in
   * rank order (the array index is the `sort_order` pickers sort by).
   *
   * The same shape as `replaceDepartments` (0103): absent = deactivated,
   * never deleted; an entry with its id and a new name is a RENAME of that
   * record, and the name copy on `users.job_level` is rewritten for every
   * member in the same transaction, so every report that groups by the name
   * stays in step.
   *
   * The service has already checked that every id belongs to this
   * organization and that no two entries collide on a name.
   */
  async replaceJobLevels(
    organizationId: number,
    items: { id: number | null; name: string }[],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE organization_job_levels SET is_active = 0
         WHERE organization_id = ${organizationId}
      `);

      const ranked = items.map((it, i) => ({ ...it, sort: i }));

      const kept = ranked.filter((it) => it.id !== null);
      if (kept.length > 0) {
        // One statement for every kept or renamed entry (§7.1).
        const rows = kept.map((it) => sql`(${it.id}::int, ${it.name}::text, ${it.sort}::int)`);
        await tx.execute(sql`
          UPDATE organization_job_levels j
             SET name = v.name, sort_order = v.sort, is_active = 1
            FROM (VALUES ${sql.join(rows, sql`, `)}) AS v (id, name, sort)
           WHERE j.id = v.id AND j.organization_id = ${organizationId}
        `);
      }

      const added = ranked.filter((it) => it.id === null);
      if (added.length > 0) {
        const rows = added.map((it) => sql`(${organizationId}, ${it.name}, ${it.sort}, 1)`);
        await tx.execute(sql`
          INSERT INTO organization_job_levels (organization_id, name, sort_order, is_active)
          VALUES ${sql.join(rows, sql`, `)}
          ON CONFLICT (organization_id, lower(name)) DO UPDATE
            SET is_active = 1, sort_order = EXCLUDED.sort_order
        `);
      }

      // Renames reach the name copy on every member, in this transaction.
      await tx.execute(sql`
        UPDATE users u
           SET job_level = j.name
          FROM organization_job_levels j
         WHERE u.organization_id = ${organizationId}
           AND j.organization_id = u.organization_id
           AND j.id = u.job_level_id
           AND u.job_level IS DISTINCT FROM j.name
      `);
    });
  }

  /**
   * Replace an organization's departments with exactly this set, by id.
   *
   * Same replace-not-diff shape as `replaceLocations` (absent = deactivated,
   * never deleted), plus one thing the other two lists cannot do: an entry
   * that arrives WITH its id and a new name is a RENAME of that record, so
   * the id people point at survives it. The name copy on `users.department`
   * is then rewritten for every member in the same transaction, which is
   * what keeps every report that still groups by the name in step (0079).
   *
   * The service has already checked that every id belongs to this
   * organization and that no two entries collide on a name.
   */
  async replaceDepartments(
    organizationId: number,
    items: { id: number | null; name: string }[],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE organization_departments SET is_active = 0
         WHERE organization_id = ${organizationId}
      `);

      const kept = items.filter((it) => it.id !== null);
      if (kept.length > 0) {
        // One statement for every kept or renamed entry (§7.1).
        const rows = kept.map((it) => sql`(${it.id}::int, ${it.name}::text)`);
        await tx.execute(sql`
          UPDATE organization_departments d
             SET name = v.name, is_active = 1
            FROM (VALUES ${sql.join(rows, sql`, `)}) AS v (id, name)
           WHERE d.id = v.id AND d.organization_id = ${organizationId}
        `);
      }

      const added = items.filter((it) => it.id === null);
      if (added.length > 0) {
        const rows = added.map((it) => sql`(${organizationId}, ${it.name}, 1)`);
        await tx.execute(sql`
          INSERT INTO organization_departments (organization_id, name, is_active)
          VALUES ${sql.join(rows, sql`, `)}
          ON CONFLICT (organization_id, lower(name)) DO UPDATE SET is_active = 1
        `);
      }

      // Renames reach the name copy on every member, in this transaction.
      await tx.execute(sql`
        UPDATE users u
           SET department = d.name
          FROM organization_departments d
         WHERE u.organization_id = ${organizationId}
           AND d.organization_id = u.organization_id
           AND d.id = u.department_id
           AND u.department IS DISTINCT FROM d.name
      `);
    });
  }

  /** Seed a brand-new tenant's departments; see `DEFAULT_DEPARTMENTS`. */
  async seedDepartments(organizationId: number, names: string[]): Promise<void> {
    if (names.length === 0) return;
    const values = names.map((name) => sql`(${organizationId}, ${name}, 1)`);
    await this.db.run(sql`
      INSERT INTO organization_departments (organization_id, name, is_active)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT DO NOTHING
    `);
  }

  /** Seed a brand-new tenant so its admin is not handed empty dropdowns. */
  async seedJobLevels(organizationId: number, names: string[]): Promise<void> {
    if (names.length === 0) return;
    const values = names.map((name, i) => sql`(${organizationId}, ${name}, ${i}, 1)`);
    await this.db.run(sql`
      INSERT INTO organization_job_levels
        (organization_id, name, sort_order, is_active)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT DO NOTHING
    `);
  }
}
