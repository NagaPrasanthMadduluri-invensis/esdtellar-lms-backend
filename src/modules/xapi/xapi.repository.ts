import { Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';

import { EXTERNAL_LESSON_CONTENT_TYPE } from '@/common/external-certifications';
import { DatabaseService } from '@/database/database.service';
import { orgScope, type OrgScope } from '@/database/org-scope';

export interface ConnectionRow {
  id: number;
  organization_id: number;
  name: string;
  client_id: string;
  default_hours: string | null;
  created_by: number | null;
  created_by_name: string | null;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  statements: number;
}

export interface ConnectionSecretRow {
  id: number;
  organization_id: number;
  name: string;
  secret_hash: string;
  default_hours: string | null;
  created_by: number | null;
  revoked_at: string | null;
}

export interface StatementDetailRow {
  id: number;
  statement_id: string;
  outcome: string;
  connection_id: number;
  r2_key: string;
  raw_pending: Record<string, unknown> | null;
  verb_id: string;
  activity_id: string;
  activity_name: string | null;
  actor_email: string | null;
  received_at: string;
  user_id: number | null;
  external_completion_id: number | null;
  connection_name: string;
  default_hours: string | null;
  created_by: number | null;
}

export interface StatementRow {
  id: number;
  statement_id: string;
  connection_id: number;
  connection_name: string;
  verb_id: string;
  activity_id: string;
  activity_name: string | null;
  actor_email: string | null;
  received_at: string;
  outcome: string;
  user_id: number | null;
  learner_name: string | null;
  external_completion_id: number | null;
}

/**
 * Every query for xAPI receive (0090). Explicit column lists, orgScope on every
 * read and write: a connection, a statement and a completion belong to ONE
 * organisation, and nothing here crosses it.
 */
@Injectable()
export class XapiRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /* ---------------- connections ---------------- */

  async listConnections(scope: OrgScope): Promise<ConnectionRow[]> {
    return this.db.all<ConnectionRow>(sql`
      SELECT c.id, c.organization_id, c.name, c.client_id, c.default_hours::text AS default_hours,
             c.created_by,
             NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS created_by_name,
             c.created_at, c.revoked_at, c.last_used_at,
             (SELECT COUNT(*)::int FROM xapi_statements s
               WHERE s.connection_id = c.id AND ${orgScope('s', scope)}) AS statements
        FROM xapi_connections c
        LEFT JOIN users u ON u.id = c.created_by
       WHERE ${orgScope('c', scope)}
       ORDER BY c.revoked_at IS NOT NULL, c.created_at DESC
    `);
  }

  async createConnection(
    scope: OrgScope,
    input: { name: string; clientId: string; secretHash: string; defaultHours: number | null; createdBy: number },
  ): Promise<number> {
    const rows = await this.db.all<{ id: number }>(sql`
      INSERT INTO xapi_connections (organization_id, name, client_id, secret_hash, default_hours, created_by)
      VALUES (${scope.organizationId}, ${input.name}, ${input.clientId}, ${input.secretHash},
              ${input.defaultHours}, ${input.createdBy})
      RETURNING id
    `);
    return rows[0].id;
  }

  async findConnection(scope: OrgScope, id: number): Promise<{ id: number; name: string; revoked_at: string | null } | null> {
    const rows = await this.db.all<{ id: number; name: string; revoked_at: string | null }>(sql`
      SELECT c.id, c.name, c.revoked_at FROM xapi_connections c
       WHERE c.id = ${id} AND ${orgScope('c', scope)}
    `);
    return rows[0] ?? null;
  }

  async revokeConnection(scope: OrgScope, id: number): Promise<void> {
    await this.db.run(sql`
      UPDATE xapi_connections c SET revoked_at = now()
       WHERE c.id = ${id} AND ${orgScope('c', scope)} AND c.revoked_at IS NULL
    `);
  }

  /**
   * By the PUBLIC client id, across organisations: this is how an incoming
   * request finds which organisation it belongs to. The ONLY unscoped read here,
   * and it returns the hash, never to a response.
   */
  async findConnectionByClientIdWithSecret(clientId: string): Promise<ConnectionSecretRow | null> {
    const rows = await this.db.all<ConnectionSecretRow>(sql`
      SELECT id, organization_id, name, secret_hash, default_hours::text AS default_hours, created_by, revoked_at
        FROM xapi_connections WHERE client_id = ${clientId}
    `);
    return rows[0] ?? null;
  }

  /** For a bearer token: the connection it names, still in the organisation it was issued for. */
  async findActiveConnection(organizationId: number, id: number): Promise<ConnectionSecretRow | null> {
    const rows = await this.db.all<ConnectionSecretRow>(sql`
      SELECT id, organization_id, name, secret_hash, default_hours::text AS default_hours, created_by, revoked_at
        FROM xapi_connections
       WHERE id = ${id} AND organization_id = ${organizationId} AND revoked_at IS NULL
    `);
    return rows[0] ?? null;
  }

  async touchConnection(scope: OrgScope, id: number): Promise<void> {
    await this.db.run(sql`
      UPDATE xapi_connections c SET last_used_at = now()
       WHERE c.id = ${id} AND ${orgScope('c', scope)}
    `);
  }

  /* ---------------- statements ---------------- */

  /**
   * Insert the index row, or report it already exists (idempotent on statement
   * id). The raw JSON goes in `raw_pending` until it is safely in R2.
   */
  async insertStatement(
    scope: OrgScope,
    input: {
      connectionId: number | null; statementId: string; verbId: string; activityId: string;
      activityName: string | null; actorEmail: string | null; r2Key: string; raw: Record<string, unknown>;
      /** A launched xAPI package's statement (0091) names its launch and package instead of a connection. */
      launchId?: number | null; packageId?: number | null;
    },
  ): Promise<{ id: number; created: boolean }> {
    const rows = await this.db.all<{ id: number }>(sql`
      INSERT INTO xapi_statements
        (organization_id, connection_id, statement_id, verb_id, activity_id, activity_name, actor_email, r2_key, raw_pending,
         launch_id, package_id)
      VALUES (${scope.organizationId}, ${input.connectionId}, ${input.statementId}, ${input.verbId},
              ${input.activityId}, ${input.activityName}, ${input.actorEmail}, ${input.r2Key},
              ${JSON.stringify(input.raw)}::jsonb, ${input.launchId ?? null}, ${input.packageId ?? null})
      ON CONFLICT (organization_id, statement_id) DO NOTHING
      RETURNING id
    `);
    if (rows[0]) return { id: rows[0].id, created: true };
    const existing = await this.db.all<{ id: number }>(sql`
      SELECT s.id FROM xapi_statements s
       WHERE s.statement_id = ${input.statementId} AND ${orgScope('s', scope)}
    `);
    return { id: existing[0].id, created: false };
  }

  /** The raw JSON is in R2 now: drop the pending copy. */
  async markStored(id: number): Promise<void> {
    await this.db.run(sql`UPDATE xapi_statements SET raw_pending = NULL WHERE id = ${id}`);
  }

  /**
   * Statements still waiting for R2, oldest first, across organisations: a
   * system job (the flush after each request), not a tenant read. Returns only
   * what the upload needs.
   */
  async listPending(limit: number): Promise<{ id: number; r2_key: string; raw_pending: Record<string, unknown> }[]> {
    return this.db.all<{ id: number; r2_key: string; raw_pending: Record<string, unknown> }>(sql`
      SELECT id, r2_key, raw_pending FROM xapi_statements
       WHERE raw_pending IS NOT NULL ORDER BY id LIMIT ${limit}
    `);
  }

  async setOutcome(
    scope: OrgScope,
    id: number,
    input: { outcome: string; userId: number | null; externalCompletionId: number | null },
  ): Promise<void> {
    await this.db.run(sql`
      UPDATE xapi_statements s
         SET outcome = ${input.outcome}, user_id = ${input.userId},
             external_completion_id = ${input.externalCompletionId}
       WHERE s.id = ${id} AND ${orgScope('s', scope)}
    `);
  }

  async listStatements(
    scope: OrgScope,
    filter: { outcome?: string; connectionId?: number; limit: number; offset: number },
  ): Promise<{ rows: StatementRow[]; total: number }> {
    const where = sql`${orgScope('s', scope)}
      ${filter.outcome ? sql`AND s.outcome = ${filter.outcome}` : sql``}
      ${filter.connectionId ? sql`AND s.connection_id = ${filter.connectionId}` : sql``}`;
    const rows = await this.db.all<StatementRow>(sql`
      SELECT s.id, s.statement_id::text AS statement_id, s.connection_id, c.name AS connection_name,
             s.verb_id, s.activity_id, s.activity_name, s.actor_email, s.received_at, s.outcome,
             s.user_id,
             NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS learner_name,
             s.external_completion_id
        FROM xapi_statements s
        JOIN xapi_connections c ON c.id = s.connection_id
        LEFT JOIN users u ON u.id = s.user_id
       WHERE ${where}
       ORDER BY s.received_at DESC, s.id DESC
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const [count] = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM xapi_statements s WHERE ${where}
    `);
    return { rows, total: count?.n ?? 0 };
  }

  /** One statement's index row, with what re-processing and the detail view need. */
  async findStatement(scope: OrgScope, id: number): Promise<StatementDetailRow | null> {
    const rows = await this.db.all<StatementDetailRow>(sql`
      SELECT s.id, s.statement_id::text AS statement_id, s.outcome, s.connection_id, s.r2_key, s.raw_pending,
             s.verb_id, s.activity_id, s.activity_name, s.actor_email, s.received_at, s.user_id,
             s.external_completion_id, c.name AS connection_name,
             c.default_hours::text AS default_hours, c.created_by
        FROM xapi_statements s
        JOIN xapi_connections c ON c.id = s.connection_id
       WHERE s.id = ${id} AND ${orgScope('s', scope)}
    `);
    return rows[0] ?? null;
  }

  /* ---------------- people ---------------- */

  /** An ACTIVE person in this organisation with this email (emails are unique platform-wide). */
  async findActiveUserByEmail(scope: OrgScope, email: string): Promise<{ id: number } | null> {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT u.id FROM users u
       WHERE lower(u.email) = ${email.toLowerCase()} AND u.is_active = 1 AND ${orgScope('u', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  async findActiveUser(scope: OrgScope, userId: number): Promise<{ id: number } | null> {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT u.id FROM users u WHERE u.id = ${userId} AND u.is_active = 1 AND ${orgScope('u', scope)}
    `);
    return rows[0] ?? null;
  }

  /* ---------------- external completions ---------------- */

  /**
   * Upsert the completion, keeping the FIRST completion date and the best score.
   * Returns the row and whether it still needs its companion course.
   */
  async upsertCompletion(
    scope: OrgScope,
    input: {
      userId: number; connectionId: number; activityId: string; title: string; providerName: string;
      completedAt: string; hours: number; score: number | null; passed: boolean | null;
    },
  ): Promise<{ id: number; course_id: number | null; hours: string; title: string; completed_at: string }> {
    const rows = await this.db.all<{ id: number; course_id: number | null; hours: string; title: string; completed_at: string }>(sql`
      INSERT INTO external_completions
        (organization_id, user_id, connection_id, activity_id, title, provider_name, completed_at, hours, score, passed)
      VALUES (${scope.organizationId}, ${input.userId}, ${input.connectionId}, ${input.activityId}, ${input.title},
              ${input.providerName}, ${input.completedAt}, ${input.hours}, ${input.score}, ${input.passed})
      ON CONFLICT (organization_id, user_id, connection_id, activity_id) DO UPDATE
        SET score = GREATEST(external_completions.score, EXCLUDED.score),
            passed = COALESCE(EXCLUDED.passed, external_completions.passed)
      RETURNING id, course_id, hours::text AS hours, title, completed_at
    `);
    return rows[0];
  }

  /**
   * The companion course that carries the hours, built in ONE statement the way
   * an approved external certification's is (0036): see `companionCourseSql`.
   */
  async createCompanionCourse(scope: OrgScope, input: CompanionInput): Promise<number | null> {
    const rows = await this.db.all<{ course_id: number }>(companionCourseSql(scope, input));
    const courseId = rows[0]?.course_id ?? null;
    if (courseId) await this.db.run(linkCompanionSql(scope, input.completionId, courseId));
    return courseId;
  }

  async listForLearner(scope: OrgScope, userId: number) {
    return this.db.all<{
      id: number; title: string; provider_name: string; completed_at: string;
      hours: string; score: string | null; passed: boolean | null;
      source: 'xapi' | 'import'; certificate_number: string | null; certificate_expiry: string | null;
    }>(sql`
      SELECT e.id, e.title, e.provider_name, e.completed_at, e.hours::text AS hours,
             e.score::text AS score, e.passed, e.source, e.certificate_number, e.certificate_expiry
        FROM external_completions e
       WHERE e.user_id = ${userId} AND ${orgScope('e', scope)}
       ORDER BY e.completed_at DESC, e.id DESC
    `);
  }

  /* ---------------- xAPI package launches (0091) ---------------- */

  async createLaunch(
    scope: OrgScope,
    input: { userId: number; packageId: number; registration: string; secretHash: string; fetchHash: string | null; expiresAt: string },
  ): Promise<number> {
    const rows = await this.db.all<{ id: number }>(sql`
      INSERT INTO xapi_launches (organization_id, user_id, package_id, registration, secret_hash, fetch_hash, expires_at)
      VALUES (${scope.organizationId}, ${input.userId}, ${input.packageId}, ${input.registration},
              ${input.secretHash}, ${input.fetchHash}, ${input.expiresAt})
      RETURNING id
    `);
    return rows[0].id;
  }

  /**
   * A launch by id, for authenticating its credential. Not org-scoped: the
   * caller is the launched content, and the launch row is what decides the
   * organisation, exactly as a connection row does for a provider.
   */
  async findLaunch(id: number): Promise<LaunchRow | null> {
    const rows = await this.db.all<LaunchRow>(sql`
      SELECT l.id, l.organization_id, l.user_id, l.package_id, l.registration::text AS registration,
             l.secret_hash, l.fetch_hash, l.fetch_used_at, l.expires_at,
             p.activity_id, p.title AS package_title, p.standard
        FROM xapi_launches l
        JOIN scorm_packages p ON p.id = l.package_id
       WHERE l.id = ${id}
    `);
    return rows[0] ?? null;
  }

  async setLaunchSecretHash(id: number, hash: string): Promise<void> {
    await this.db.run(sql`UPDATE xapi_launches SET secret_hash = ${hash} WHERE id = ${id}`);
  }

  /** Spend a cmi5 fetch token: true only for the first call (cmi5 §8.2). */
  async useFetch(id: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE xapi_launches SET fetch_used_at = now()
       WHERE id = ${id} AND fetch_used_at IS NULL
      RETURNING id
    `);
    return rows.length > 0;
  }

  /** Expired launches, system housekeeping (called after a new launch). */
  async deleteExpiredLaunches(): Promise<void> {
    await this.db.run(sql`DELETE FROM xapi_launches WHERE expires_at < now() - interval '7 days'`);
  }

  /** The xAPI statements a learner's launches of one package produced, newest first (admin attempts view). */
  async listPackageStatements(scope: OrgScope, packageId: number, userId: number) {
    return this.db.all<{ id: number; statement_id: string; verb_id: string; received_at: string }>(sql`
      SELECT s.id, s.statement_id::text AS statement_id, s.verb_id, s.received_at
        FROM xapi_statements s
       WHERE s.package_id = ${packageId} AND s.user_id = ${userId} AND ${orgScope('s', scope)}
       ORDER BY s.received_at DESC
       LIMIT 200
    `);
  }

  /* ---------------- State API (0091) ---------------- */

  async getState(scope: OrgScope, key: StateKey): Promise<{ content: string; content_type: string; updated_at: string } | null> {
    const rows = await this.db.all<{ content: string; content_type: string; updated_at: string }>(sql`
      SELECT st.content, st.content_type, st.updated_at
        FROM xapi_state st
       WHERE st.user_id = ${key.userId} AND st.package_id = ${key.packageId} AND st.activity_id = ${key.activityId}
         AND st.registration = ${key.registration} AND st.state_id = ${key.stateId} AND ${orgScope('st', scope)}
    `);
    return rows[0] ?? null;
  }

  async putState(scope: OrgScope, key: StateKey, content: string, contentType: string): Promise<void> {
    await this.db.run(sql`
      INSERT INTO xapi_state (organization_id, user_id, package_id, activity_id, registration, state_id, content, content_type)
      VALUES (${scope.organizationId}, ${key.userId}, ${key.packageId}, ${key.activityId}, ${key.registration},
              ${key.stateId}, ${content}, ${contentType})
      ON CONFLICT (organization_id, user_id, package_id, activity_id, registration, state_id)
      DO UPDATE SET content = EXCLUDED.content, content_type = EXCLUDED.content_type, updated_at = now()
    `);
  }

  async deleteState(scope: OrgScope, key: StateKey): Promise<void> {
    await this.db.run(sql`
      DELETE FROM xapi_state st
       WHERE st.user_id = ${key.userId} AND st.package_id = ${key.packageId} AND st.activity_id = ${key.activityId}
         AND st.registration = ${key.registration} AND st.state_id = ${key.stateId} AND ${orgScope('st', scope)}
    `);
  }
}

export interface CompanionInput {
  completionId: number;
  userId: number;
  title: string;
  providerName: string;
  minutes: number;
  completedAt: string;
  assignedBy: number | null;
}

/**
 * The companion course that carries an External completion's hours, in ONE
 * statement, the way an approved external certification's is (0036): course
 * (marked by `xapi_completion_id`), module, one `external` lesson of the
 * completion's length, the assignment and the lesson completion, all dated at
 * the completion. No certificate: nothing issues one for a course completed
 * this way. Idempotent: a second run for the same completion builds nothing.
 * Shared by xAPI receive (0090) and the learning history import (0128), which
 * runs it inside its own per-row transaction.
 */
export function companionCourseSql(scope: OrgScope, input: CompanionInput): SQL {
  return sql`
      WITH new_course AS (
        INSERT INTO courses (organization_id, name, description, is_active, xapi_completion_id, category)
        VALUES (${scope.organizationId}, ${input.title},
                ${`Completed outside Spectra LMS · ${input.providerName}`}, 1, ${input.completionId}, NULL)
        ON CONFLICT (xapi_completion_id) WHERE xapi_completion_id IS NOT NULL DO NOTHING
        RETURNING id
      ), new_module AS (
        INSERT INTO course_modules (organization_id, course_id, title, sort_order, is_active)
        SELECT ${scope.organizationId}, id, 'External completion', 0, 1 FROM new_course
        RETURNING id, course_id
      ), new_lesson AS (
        INSERT INTO lessons
          (organization_id, course_id, module_id, title, description, content_type, duration_minutes, sort_order, is_preview, is_active)
        SELECT ${scope.organizationId}, course_id, id, ${input.title}, ${`Completed in ${input.providerName}.`},
               ${EXTERNAL_LESSON_CONTENT_TYPE}, ${input.minutes}, 0, 0, 1
          FROM new_module
        RETURNING id, course_id
      ), new_assignment AS (
        INSERT INTO user_course_assignments (organization_id, user_id, course_id, assigned_by, assigned_at)
        SELECT ${scope.organizationId}, ${input.userId}, course_id, ${input.assignedBy}, ${input.completedAt}
          FROM new_lesson
        ON CONFLICT (user_id, course_id) DO NOTHING
        RETURNING course_id
      ), new_completion AS (
        INSERT INTO user_lesson_completions (organization_id, user_id, lesson_id, completed_at)
        SELECT ${scope.organizationId}, ${input.userId}, id, ${input.completedAt} FROM new_lesson
        ON CONFLICT (user_id, lesson_id) DO NOTHING
        RETURNING lesson_id
      )
      SELECT course_id FROM new_lesson
    `;
}

/** Point the completion at its companion course. */
export function linkCompanionSql(scope: OrgScope, completionId: number, courseId: number): SQL {
  return sql`
    UPDATE external_completions e SET course_id = ${courseId}
     WHERE e.id = ${completionId} AND ${orgScope('e', scope)}
  `;
}

export interface LaunchRow {
  id: number;
  organization_id: number;
  user_id: number;
  package_id: number;
  registration: string;
  secret_hash: string;
  fetch_hash: string | null;
  fetch_used_at: string | null;
  expires_at: string;
  activity_id: string | null;
  package_title: string;
  standard: 'scorm' | 'tincan' | 'cmi5';
}

export interface StateKey {
  userId: number;
  packageId: number;
  activityId: string;
  registration: string;
  stateId: string;
}
