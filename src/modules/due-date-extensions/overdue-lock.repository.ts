import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { indiaTodaySql } from '@/database/india-time';
import { orgScope, type OrgScope } from '@/database/org-scope';

import { overdueLockedSql } from './overdue-lock.sql';

export interface LockStateRow {
  assignment_id: number;
  stored_due_date: string | null;
  locked: boolean;
  today: string;
}

export interface ExtensionRequestRow {
  id: number;
  status: string;
  reason: string;
  created_at: string;
  decided_at: string | null;
  new_due_date: string | null;
  decision_note: string | null;
}

/**
 * Reads behind the due-date lock. Raw SQL, snake_case, explicit columns.
 * Returns null / [] and never throws HTTP: the service decides 403 vs 404.
 */
@Injectable()
export class OverdueLockRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /** One round trip: does the assignment exist, what is its date, is it locked. */
  async lockState(
    scope: OrgScope,
    userId: number,
    courseId: number,
  ): Promise<LockStateRow | null> {
    const rows = await this.db.all<LockStateRow>(sql`
      SELECT uca.id AS assignment_id,
             uca.due_date AS stored_due_date,
             ${overdueLockedSql('uca', 'c')} AS locked,
             ${indiaTodaySql()}::text AS today
        FROM user_course_assignments uca
        JOIN courses c ON c.id = uca.course_id
       WHERE uca.user_id = ${userId}
         AND uca.course_id = ${courseId}
         AND ${orgScope('uca', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** Newest first. At most two rows exist per assignment (the cap). */
  async requestsForAssignment(
    scope: OrgScope,
    assignmentId: number,
  ): Promise<ExtensionRequestRow[]> {
    return this.db.all<ExtensionRequestRow>(sql`
      SELECT x.id, x.status, x.reason, x.created_at, x.decided_at,
             x.new_due_date, x.decision_note
        FROM due_date_extension_requests x
       WHERE x.assignment_id = ${assignmentId}
         AND ${orgScope('x', scope)}
       ORDER BY x.created_at DESC, x.id DESC
    `);
  }
}
