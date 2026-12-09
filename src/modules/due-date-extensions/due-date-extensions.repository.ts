import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { EXTENSION_REQUEST_LIMIT, type ExtensionStatus } from '@/common/due-date-extensions';
import { DatabaseService } from '@/database/database.service';
import { indiaTodaySql } from '@/database/india-time';
import { orgScope, type OrgScope } from '@/database/org-scope';

export interface AdminRow {
  id: number;
  status: ExtensionStatus;
  reason: string;
  requested_at: string;
  decided_at: string | null;
  decided_by_name: string | null;
  decision_note: string | null;
  learner: { id: number; name: string; email: string; department: string | null };
  course: { id: number; public_id: string | null; name: string };
  due_date_at_request: string | null;
  current_due_date: string | null;
  new_due_date: string | null;
  progress_pct: number;
  requests_used: number;
  requests_limit: number;
}

export interface DecisionRow {
  id: number;
  status: string;
  assignment_id: number;
  user_id: number;
  course_id: number;
  course_name: string;
  course_public_id: string | null;
  learner_first_name: string;
  learner_last_name: string;
  current_due_date: string | null;
  today: string;
}

export type CreateResult =
  | { kind: 'created'; id: number }
  | { kind: 'pending' }
  | { kind: 'limit' };

/**
 * Requests for more time. Raw SQL, explicit columns, org-scoped on every read.
 * Never throws HTTP: the service turns the discriminated results into status codes.
 */
@Injectable()
export class DueDateExtensionsRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * One statement enforces the limit (L1); the partial unique index enforces
   * one pending per assignment (L2), so two concurrent asks give one row.
   */
  async createRequest(
    scope: OrgScope,
    input: { assignmentId: number; userId: number; courseId: number; reason: string; dueDate: string | null },
  ): Promise<CreateResult> {
    try {
      const rows = await this.db.all<{ id: number }>(sql`
        INSERT INTO due_date_extension_requests
          (organization_id, assignment_id, user_id, course_id, reason, due_date_at_request)
        SELECT ${scope.organizationId}, ${input.assignmentId}, ${input.userId},
               ${input.courseId}, ${input.reason}, ${input.dueDate}
         WHERE (SELECT COUNT(*) FROM due_date_extension_requests
                 WHERE assignment_id = ${input.assignmentId}) < ${EXTENSION_REQUEST_LIMIT}
        RETURNING id
      `);
      return rows[0] ? { kind: 'created', id: Number(rows[0].id) } : { kind: 'limit' };
    } catch (error) {
      if (isUniqueViolation(error)) return { kind: 'pending' };
      throw error;
    }
  }

  private adminSelect(scope: OrgScope) {
    return sql`
      SELECT x.id, x.status, x.reason,
             x.created_at AS requested_at, x.decided_at, x.decision_note,
             NULLIF(TRIM(COALESCE(d.first_name, '') || ' ' || COALESCE(d.last_name, '')), '') AS decided_by_name,
             u.id AS learner_id,
             TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS learner_name,
             u.email AS learner_email, u.department AS learner_department,
             c.id AS course_id, c.public_id AS course_public_id, c.name AS course_name,
             x.due_date_at_request, uca.due_date AS current_due_date, x.new_due_date,
             COALESCE((
               SELECT ROUND(100.0 * COUNT(ulc.lesson_id) / NULLIF(COUNT(l.id), 0))::int
                 FROM lessons l
                 JOIN course_modules cm ON cm.id = l.module_id
                 LEFT JOIN user_lesson_completions ulc
                   ON ulc.lesson_id = l.id AND ulc.user_id = x.user_id
                WHERE cm.course_id = x.course_id AND l.is_active = 1 AND cm.is_active = 1
             ), 0) AS progress_pct,
             (SELECT COUNT(*)::int FROM due_date_extension_requests y
               WHERE y.assignment_id = x.assignment_id) AS requests_used
        FROM due_date_extension_requests x
        JOIN users u ON u.id = x.user_id
        JOIN courses c ON c.id = x.course_id
        LEFT JOIN user_course_assignments uca ON uca.id = x.assignment_id
        LEFT JOIN users d ON d.id = x.decided_by
       WHERE ${orgScope('x', scope)}`;
  }

  async listForAdmin(
    scope: OrgScope,
    opts: { status?: ExtensionStatus; limit: number; offset: number },
  ): Promise<AdminRow[]> {
    const filter = opts.status ? sql` AND x.status = ${opts.status}` : sql``;
    const order =
      opts.status === 'pending'
        ? sql` ORDER BY x.created_at ASC, x.id ASC`
        : sql` ORDER BY x.created_at DESC, x.id DESC`;
    const rows = await this.db.all<Record<string, unknown>>(
      sql`${this.adminSelect(scope)}${filter}${order} LIMIT ${opts.limit} OFFSET ${opts.offset}`,
    );
    return rows.map(toAdminRow);
  }

  async findAdminRow(scope: OrgScope, id: number): Promise<AdminRow | null> {
    const rows = await this.db.all<Record<string, unknown>>(
      sql`${this.adminSelect(scope)} AND x.id = ${id}`,
    );
    return rows[0] ? toAdminRow(rows[0]) : null;
  }

  async statusCounts(scope: OrgScope): Promise<Record<ExtensionStatus, number>> {
    const rows = await this.db.all<{ status: string; n: number }>(sql`
      SELECT x.status, COUNT(*)::int AS n
        FROM due_date_extension_requests x
       WHERE ${orgScope('x', scope)}
       GROUP BY x.status
    `);
    const counts = { pending: 0, approved: 0, declined: 0 };
    for (const r of rows) {
      if (r.status in counts) counts[r.status as ExtensionStatus] = Number(r.n);
    }
    return counts;
  }

  async findForDecision(scope: OrgScope, id: number): Promise<DecisionRow | null> {
    const rows = await this.db.all<DecisionRow>(sql`
      SELECT x.id, x.status, x.assignment_id, x.user_id, x.course_id,
             c.name AS course_name, c.public_id AS course_public_id,
             u.first_name AS learner_first_name, u.last_name AS learner_last_name,
             uca.due_date AS current_due_date,
             ${indiaTodaySql()}::text AS today
        FROM due_date_extension_requests x
        JOIN courses c ON c.id = x.course_id
        JOIN users u ON u.id = x.user_id
        LEFT JOIN user_course_assignments uca ON uca.id = x.assignment_id
       WHERE x.id = ${id} AND ${orgScope('x', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** Approve: request and the assignment's due date move together, or not at all. */
  async approve(
    scope: OrgScope,
    input: { id: number; assignmentId: number; decidedBy: number; newDueDate: string; note: string | null },
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const updated = await tx.execute(sql`
        UPDATE due_date_extension_requests
           SET status = 'approved', new_due_date = ${input.newDueDate},
               decided_by = ${input.decidedBy}, decided_at = now(),
               decision_note = ${input.note}, updated_at = now()
         WHERE id = ${input.id} AND status = 'pending'
           AND organization_id = ${scope.organizationId}
        RETURNING id
      `);
      if (rowCount(updated) === 0) return false;
      await tx.execute(sql`
        UPDATE user_course_assignments
           SET due_date = ${input.newDueDate}
         WHERE id = ${input.assignmentId} AND organization_id = ${scope.organizationId}
      `);
      return true;
    });
  }

  async decline(
    scope: OrgScope,
    input: { id: number; decidedBy: number; note: string | null },
  ): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE due_date_extension_requests
         SET status = 'declined', decided_by = ${input.decidedBy}, decided_at = now(),
             decision_note = ${input.note}, updated_at = now()
       WHERE id = ${input.id} AND status = 'pending'
         AND organization_id = ${scope.organizationId}
      RETURNING id
    `);
    return rows.length > 0;
  }
}

function rowCount(result: unknown): number {
  const r = result as { rowCount?: number; rows?: unknown[] } | unknown[];
  if (Array.isArray(r)) return r.length;
  if (typeof r?.rowCount === 'number') return r.rowCount;
  return r?.rows?.length ?? 0;
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

function day(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  return String(v).slice(0, 10);
}

function toAdminRow(r: Record<string, unknown>): AdminRow {
  return {
    id: Number(r.id),
    status: r.status as ExtensionStatus,
    reason: String(r.reason ?? ''),
    requested_at: String(r.requested_at),
    decided_at: (r.decided_at as string | null) ?? null,
    decided_by_name: (r.decided_by_name as string | null) ?? null,
    decision_note: (r.decision_note as string | null) ?? null,
    learner: {
      id: Number(r.learner_id),
      name: String(r.learner_name ?? ''),
      email: String(r.learner_email ?? ''),
      department: (r.learner_department as string | null) ?? null,
    },
    course: {
      id: Number(r.course_id),
      public_id: (r.course_public_id as string | null) ?? null,
      name: String(r.course_name ?? ''),
    },
    due_date_at_request: day(r.due_date_at_request),
    current_due_date: day(r.current_due_date),
    new_due_date: day(r.new_due_date),
    progress_pct: Number(r.progress_pct ?? 0),
    requests_used: Number(r.requests_used ?? 0),
    requests_limit: EXTENSION_REQUEST_LIMIT,
  };
}
