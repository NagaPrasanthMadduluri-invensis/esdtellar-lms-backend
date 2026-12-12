import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';

import type { ListEntry, ListKey } from './hr-mapping';

export interface HrConnectionRow {
  organization_id: number;
  provider: string;
  credentials_enc: string;
  config: Record<string, string>;
  key_last4: string;
  account_name: string | null;
  connected_summary: string | null;
  fetch_state: 'idle' | 'running' | 'failed';
  fetch_error: unknown;
  fetch_started_at: string | null;
  staged_enc: string | null;
  staged_count: number | null;
  staged_at: string | null;
  field_catalogue: unknown;
  field_matches: Record<string, string | null>;
  value_matches: Record<string, unknown>;
  /** What the AI matched automatically after the last read (0121). */
  ai_matches: unknown;
  /** 'api' (read with the stored key) or 'file' (an uploaded export, 0123). */
  source: 'api' | 'file';
  last_import_at: string | null;
  last_import_summary: unknown;
  created_at: string;
  updated_at: string;
}

/** Staged employee data is personal data: kept at most this long. */
export const STAGED_MAX_DAYS = 7;

/**
 * Every query of the direct HR import (0120). Raw SQL, snake_case, like the
 * HRIS Hub repository beside it. Each method names its organization.
 */
@Injectable()
export class HrIntegrationsRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /** The connection, with staged data older than the limit treated as gone. */
  async connection(organizationId: number): Promise<HrConnectionRow | null> {
    const rows = await this.db.all<HrConnectionRow>(sql`
      SELECT organization_id, provider, credentials_enc, config, key_last4, account_name,
             connected_summary, fetch_state, fetch_error, fetch_started_at,
             CASE WHEN staged_at > now() - make_interval(days => ${STAGED_MAX_DAYS}) THEN staged_enc END AS staged_enc,
             CASE WHEN staged_at > now() - make_interval(days => ${STAGED_MAX_DAYS}) THEN staged_count END AS staged_count,
             CASE WHEN staged_at > now() - make_interval(days => ${STAGED_MAX_DAYS}) THEN staged_at END AS staged_at,
             CASE WHEN staged_at > now() - make_interval(days => ${STAGED_MAX_DAYS}) THEN field_catalogue END AS field_catalogue,
             field_matches, value_matches, ai_matches, source, last_import_at, last_import_summary, created_at, updated_at
        FROM organization_hr_connections
       WHERE organization_id = ${organizationId}
    `);
    return rows[0] ?? null;
  }

  /** Save a new connection, or new details for the same one. A different provider starts afresh. */
  async saveConnection(
    organizationId: number,
    input: { provider: string; credentialsEnc: string; config: Record<string, string>; keyLast4: string; accountName: string | null; summary: string; createdBy: number | null; source?: 'api' | 'file' },
  ): Promise<void> {
    await this.db.run(sql`
      INSERT INTO organization_hr_connections
        (organization_id, provider, credentials_enc, config, key_last4, account_name, connected_summary, created_by, source)
      VALUES (${organizationId}, ${input.provider}, ${input.credentialsEnc}, ${JSON.stringify(input.config)}::jsonb,
              ${input.keyLast4}, ${input.accountName}, ${input.summary}, ${input.createdBy}, ${input.source ?? 'api'})
      ON CONFLICT (organization_id) DO UPDATE SET
        source            = EXCLUDED.source,
        credentials_enc   = EXCLUDED.credentials_enc,
        config            = EXCLUDED.config,
        key_last4         = EXCLUDED.key_last4,
        account_name      = EXCLUDED.account_name,
        connected_summary = EXCLUDED.connected_summary,
        fetch_error       = NULL,
        updated_at        = now()
      WHERE organization_hr_connections.provider = EXCLUDED.provider
    `);
  }

  async deleteConnection(organizationId: number): Promise<void> {
    await this.db.run(sql`DELETE FROM organization_hr_connections WHERE organization_id = ${organizationId}`);
  }

  /** Claim the fetch. False when one is already running (and not stuck for 15 minutes). */
  async startFetch(organizationId: number): Promise<boolean> {
    const rows = await this.db.all<{ organization_id: number }>(sql`
      UPDATE organization_hr_connections
         SET fetch_state = 'running', fetch_error = NULL, fetch_started_at = now(), updated_at = now()
       WHERE organization_id = ${organizationId}
         AND (fetch_state <> 'running' OR fetch_started_at < now() - interval '15 minutes')
      RETURNING organization_id
    `);
    return rows.length > 0;
  }

  async finishFetch(organizationId: number, input: { stagedEnc: string; count: number; catalogue: unknown }): Promise<void> {
    await this.db.run(sql`
      UPDATE organization_hr_connections
         SET fetch_state = 'idle', fetch_error = NULL, staged_enc = ${input.stagedEnc},
             staged_count = ${input.count}, staged_at = now(),
             field_catalogue = ${JSON.stringify(input.catalogue)}::jsonb, updated_at = now()
       WHERE organization_id = ${organizationId}
    `);
  }

  async failFetch(organizationId: number, error: unknown): Promise<void> {
    await this.db.run(sql`
      UPDATE organization_hr_connections
         SET fetch_state = 'failed', fetch_error = ${JSON.stringify(error)}::jsonb, updated_at = now()
       WHERE organization_id = ${organizationId}
    `);
  }

  /**
   * Values an admin gave in the review table: written to the person and locked
   * (hris_locked_fields), so later imports keep them like any admin edit.
   */
  async applyOverride(organizationId: number, hubId: string, set: { job_role?: string; department_id?: number; location_id?: number; job_level_id?: number }, locks: string[]): Promise<number | null> {
    const parts = [
      set.job_role !== undefined ? sql`job_role = ${set.job_role}` : null,
      set.department_id !== undefined ? sql`department_id = ${set.department_id}` : null,
      set.location_id !== undefined ? sql`location_id = ${set.location_id}` : null,
      set.job_level_id !== undefined ? sql`job_level_id = ${set.job_level_id}` : null,
    ].filter((p): p is NonNullable<typeof p> => p !== null);
    if (parts.length === 0) return null;
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE users
         SET ${sql.join(parts, sql`, `)},
             hris_locked_fields = ARRAY(
               SELECT DISTINCT f FROM unnest(hris_locked_fields || ARRAY[${sql.join(locks.map((f) => sql`${f}`), sql`, `)}]::text[]) AS f ORDER BY f)
       WHERE organization_id = ${organizationId} AND hub_id = ${hubId}
      RETURNING id
    `);
    return rows[0]?.id ?? null;
  }

  /** Job roles already used in the organization: suggestions for the review table. */
  async jobRoles(organizationId: number): Promise<string[]> {
    const rows = await this.db.all<{ job_role: string }>(sql`
      SELECT DISTINCT job_role FROM users
       WHERE organization_id = ${organizationId} AND job_role IS NOT NULL AND btrim(job_role) <> ''
       ORDER BY job_role LIMIT 300
    `);
    return rows.map((r) => r.job_role);
  }

  /** Automatic AI matching after a read (0121): the merged choices and what the AI did. */
  async saveAiMatches(organizationId: number, fields: Record<string, string | null>, values: Record<string, unknown>, ai: unknown): Promise<void> {
    await this.db.run(sql`
      UPDATE organization_hr_connections
         SET field_matches = ${JSON.stringify(fields)}::jsonb,
             value_matches = ${JSON.stringify(values)}::jsonb,
             ai_matches = ${JSON.stringify(ai)}::jsonb,
             updated_at = now()
       WHERE organization_id = ${organizationId}
    `);
  }

  async saveMatches(organizationId: number, fields: Record<string, string | null>, values: Record<string, unknown>): Promise<void> {
    await this.db.run(sql`
      UPDATE organization_hr_connections
         SET field_matches = ${JSON.stringify(fields)}::jsonb,
             value_matches = ${JSON.stringify(values)}::jsonb,
             updated_at = now()
       WHERE organization_id = ${organizationId}
    `);
  }

  /** After an import: keep the result, drop the employee data. */
  async saveImport(organizationId: number, summary: unknown): Promise<void> {
    await this.db.run(sql`
      UPDATE organization_hr_connections
         SET last_import_at = now(), last_import_summary = ${JSON.stringify(summary)}::jsonb,
             staged_enc = NULL, staged_count = NULL, staged_at = NULL, field_catalogue = NULL,
             updated_at = now()
       WHERE organization_id = ${organizationId}
    `);
  }

  /** The 7-day limit on staged personal data, for every organization. */
  async clearExpiredStaged(): Promise<number> {
    const rows = await this.db.all<{ organization_id: number }>(sql`
      UPDATE organization_hr_connections
         SET staged_enc = NULL, staged_count = NULL, staged_at = NULL, field_catalogue = NULL
       WHERE staged_at IS NOT NULL AND staged_at <= now() - make_interval(days => ${STAGED_MAX_DAYS})
      RETURNING organization_id
    `);
    return rows.length;
  }

  /** The organization's ACTIVE departments, locations and job levels: the only values an import may use. */
  async lists(organizationId: number): Promise<Record<ListKey, ListEntry[]>> {
    const [department, location, job_level] = await Promise.all([
      this.db.all<ListEntry>(sql`
        SELECT id, name FROM organization_departments
         WHERE organization_id = ${organizationId} AND is_active = 1 ORDER BY lower(name)
      `),
      this.db.all<ListEntry>(sql`
        SELECT id, name FROM organization_locations
         WHERE organization_id = ${organizationId} AND is_active = 1 ORDER BY lower(name)
      `),
      this.db.all<ListEntry>(sql`
        SELECT id, name FROM organization_job_levels
         WHERE organization_id = ${organizationId} AND is_active = 1 ORDER BY sort_order, lower(name)
      `),
    ]);
    return { department, location, job_level };
  }

  /** Names of every entry (active or not), to show a person's current value. */
  async listNames(organizationId: number): Promise<Record<ListKey, Map<number, string>>> {
    const [d, l, j] = await Promise.all([
      this.db.all<ListEntry>(sql`SELECT id, name FROM organization_departments WHERE organization_id = ${organizationId}`),
      this.db.all<ListEntry>(sql`SELECT id, name FROM organization_locations WHERE organization_id = ${organizationId}`),
      this.db.all<ListEntry>(sql`SELECT id, name FROM organization_job_levels WHERE organization_id = ${organizationId}`),
    ]);
    const m = (rows: ListEntry[]) => new Map(rows.map((r) => [r.id, r.name]));
    return { department: m(d), location: m(l), job_level: m(j) };
  }
}
