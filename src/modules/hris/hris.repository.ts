import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';

import type { LmsPerson } from './hris-plan';

export interface ConnectionRow {
  organization_id: number;
  hub_company_id: string;
  hub_company_name: string | null;
  api_key_enc: string;
  api_key_last4: string;
  last_synced_at: string | null;
  last_sync_summary: unknown;
  updated_at: string;
}

export interface ListEntryRow {
  id: number;
  name: string;
  hub_id: string | null;
  is_active: number;
}

/**
 * Every query of the HR sync. Raw SQL, snake_case throughout, like the
 * workforce-list repository it sits beside. Each method names its
 * organization explicitly; the delegated platform route has already minted a
 * scope for that organization (OrganizationsService.scopeFor).
 */
@Injectable()
export class HrisRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  async connection(organizationId: number): Promise<ConnectionRow | null> {
    const rows = await this.db.all<ConnectionRow>(sql`
      SELECT organization_id, hub_company_id, hub_company_name, api_key_enc, api_key_last4,
             last_synced_at, last_sync_summary, updated_at
        FROM organization_hris_connections
       WHERE organization_id = ${organizationId}
    `);
    return rows[0] ?? null;
  }

  async saveConnection(
    organizationId: number,
    input: { hubCompanyId: string; hubCompanyName: string; apiKeyEnc: string; apiKeyLast4: string },
  ): Promise<void> {
    await this.db.run(sql`
      INSERT INTO organization_hris_connections
        (organization_id, hub_company_id, hub_company_name, api_key_enc, api_key_last4)
      VALUES (${organizationId}, ${input.hubCompanyId}, ${input.hubCompanyName}, ${input.apiKeyEnc}, ${input.apiKeyLast4})
      ON CONFLICT (organization_id) DO UPDATE SET
        hub_company_id   = EXCLUDED.hub_company_id,
        hub_company_name = EXCLUDED.hub_company_name,
        api_key_enc      = EXCLUDED.api_key_enc,
        api_key_last4    = EXCLUDED.api_key_last4,
        updated_at       = now()
    `);
  }

  async deleteConnection(organizationId: number): Promise<void> {
    await this.db.run(sql`
      DELETE FROM organization_hris_connections WHERE organization_id = ${organizationId}
    `);
  }

  async saveSyncResult(organizationId: number, summary: unknown): Promise<void> {
    await this.db.run(sql`
      UPDATE organization_hris_connections
         SET last_synced_at = now(), last_sync_summary = ${JSON.stringify(summary)}::jsonb
       WHERE organization_id = ${organizationId}
    `);
  }

  /** Everyone in the organization, in the shape the plan compares against. */
  async people(organizationId: number): Promise<LmsPerson[]> {
    const rows = await this.db.all<Omit<LmsPerson, 'is_active' | 'locked'> & { is_active: number; locked: string[] | null }>(sql`
      SELECT id, hub_id, email, first_name, last_name, department_id, location_id, job_level_id,
             job_role, employee_id, manager_id, is_active, role, hris_locked_fields AS locked, created_at
        FROM users
       WHERE organization_id = ${organizationId}
    `);
    return rows.map((r) => ({ ...r, is_active: r.is_active === 1, locked: r.locked ?? [] }));
  }

  /** Which of these (lower-cased) emails belong to accounts in OTHER organizations. */
  async emailsElsewhere(organizationId: number, emails: string[]): Promise<Set<string>> {
    if (emails.length === 0) return new Set();
    const rows = await this.db.all<{ email: string }>(sql`
      SELECT lower(email) AS email
        FROM users
       WHERE organization_id <> ${organizationId}
         AND email IN (${sql.join(emails.map((e) => sql`${e}`), sql`, `)})
    `);
    return new Set(rows.map((r) => r.email));
  }

  async departments(organizationId: number): Promise<ListEntryRow[]> {
    return this.db.all<ListEntryRow>(sql`
      SELECT id, name, hub_id, is_active FROM organization_departments
       WHERE organization_id = ${organizationId}
    `);
  }

  async locations(organizationId: number): Promise<ListEntryRow[]> {
    return this.db.all<ListEntryRow>(sql`
      SELECT id, name, hub_id, is_active FROM organization_locations
       WHERE organization_id = ${organizationId}
    `);
  }

  /**
   * Add (or link and re-activate) a department the Hub names. A same-named
   * entry is reused rather than duplicated (the list is unique on
   * lower(name)), and it takes the Hub id only if it has none yet.
   */
  async upsertDepartment(organizationId: number, name: string, hubId: string, remoteId: string | null) {
    const rows = await this.db.all<{ id: number; name: string }>(sql`
      INSERT INTO organization_departments (organization_id, name, hub_id, remote_id, is_active)
      VALUES (${organizationId}, ${name}, ${hubId}, ${remoteId}, 1)
      ON CONFLICT (organization_id, lower(name)) DO UPDATE SET
        is_active = 1,
        hub_id    = COALESCE(organization_departments.hub_id, EXCLUDED.hub_id),
        remote_id = COALESCE(organization_departments.remote_id, EXCLUDED.remote_id)
      RETURNING id, name
    `);
    return rows[0];
  }

  async upsertLocation(organizationId: number, name: string, hubId: string, remoteId: string | null) {
    const rows = await this.db.all<{ id: number; name: string }>(sql`
      INSERT INTO organization_locations (organization_id, name, hub_id, remote_id, is_active)
      VALUES (${organizationId}, ${name}, ${hubId}, ${remoteId}, 1)
      ON CONFLICT (organization_id, lower(name)) DO UPDATE SET
        is_active = 1,
        hub_id    = COALESCE(organization_locations.hub_id, EXCLUDED.hub_id),
        remote_id = COALESCE(organization_locations.remote_id, EXCLUDED.remote_id)
      RETURNING id, name
    `);
    return rows[0];
  }

  async createPerson(
    organizationId: number,
    input: {
      firstName: string;
      lastName: string;
      email: string;
      passwordHash: string;
      employeeId: string | null;
      jobRole: string | null;
      department: { id: number; name: string } | null;
      location: { id: number; name: string } | null;
      /** Direct HR imports only (0120). */
      jobLevel?: { id: number; name: string } | null;
      roleId: number;
      role: string;
      hubId: string;
      remoteId: string | null;
    },
  ): Promise<number> {
    const rows = await this.db.all<{ id: number }>(sql`
      INSERT INTO users
        (organization_id, first_name, last_name, email, password, role, role_id,
         employee_id, job_role, department, department_id, location, location_id,
         job_level, job_level_id, hub_id, remote_id, welcome_pending_since)
      VALUES
        (${organizationId}, ${input.firstName}, ${input.lastName}, ${input.email}, ${input.passwordHash},
         ${input.role}, ${input.roleId}, ${input.employeeId}, ${input.jobRole},
         ${input.department?.name ?? null}, ${input.department?.id ?? null},
         ${input.location?.name ?? null}, ${input.location?.id ?? null},
         ${input.jobLevel?.name ?? null}, ${input.jobLevel?.id ?? null},
         ${input.hubId}, ${input.remoteId}, now())
      RETURNING id
    `);
    return rows[0].id;
  }

  /** Write the HR values chosen by the plan, and the Hub ids. */
  async updatePerson(
    organizationId: number,
    userId: number,
    input: {
      hubId: string;
      remoteId: string | null;
      firstName?: string;
      lastName?: string;
      email?: string;
      department?: { id: number; name: string } | null;
      location?: { id: number; name: string } | null;
      jobLevel?: { id: number; name: string } | null;
      jobRole?: string | null;
      employeeId?: string | null;
    },
  ): Promise<void> {
    const sets = [sql`hub_id = ${input.hubId}`, sql`remote_id = ${input.remoteId}`];
    if (input.firstName !== undefined) sets.push(sql`first_name = ${input.firstName}`);
    if (input.lastName !== undefined) sets.push(sql`last_name = ${input.lastName}`);
    if (input.email !== undefined) sets.push(sql`email = ${input.email}`);
    if (input.department !== undefined) {
      sets.push(sql`department = ${input.department?.name ?? null}`, sql`department_id = ${input.department?.id ?? null}`);
    }
    if (input.location !== undefined) {
      sets.push(sql`location = ${input.location?.name ?? null}`, sql`location_id = ${input.location?.id ?? null}`);
    }
    if (input.jobLevel !== undefined) {
      sets.push(sql`job_level = ${input.jobLevel?.name ?? null}`, sql`job_level_id = ${input.jobLevel?.id ?? null}`);
    }
    if (input.jobRole !== undefined) sets.push(sql`job_role = ${input.jobRole}`);
    if (input.employeeId !== undefined) sets.push(sql`employee_id = ${input.employeeId}`);
    await this.db.run(sql`
      UPDATE users SET ${sql.join(sets, sql`, `)}
       WHERE id = ${userId} AND organization_id = ${organizationId}
    `);
  }

  /** Set many managers in one statement. Pairs never cross organizations. */
  async setManagers(organizationId: number, pairs: { userId: number; managerId: number | null }[]): Promise<void> {
    if (pairs.length === 0) return;
    const values = sql.join(
      pairs.map((p) => sql`(${p.userId}::int, ${p.managerId}::int)`),
      sql`, `,
    );
    await this.db.run(sql`
      UPDATE users u SET manager_id = v.manager_id
        FROM (VALUES ${values}) AS v(user_id, manager_id)
       WHERE u.id = v.user_id AND u.organization_id = ${organizationId}
         AND u.manager_id IS DISTINCT FROM v.manager_id
    `);
  }
}
