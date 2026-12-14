import { Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { indiaWallClockSql } from '@/database/india-time';
import { orgScope, type OrgScope } from '@/database/org-scope';
import { companionCourseSql, linkCompanionSql } from '@/modules/xapi/xapi.repository';

import type { Counts, Outcome, Person, PlannedRow } from './history-plan';

export type BatchStatus = 'previewed' | 'importing' | 'imported' | 'failed' | 'discarded' | 'undoing' | 'undone' | 'expired';

export interface BatchRow {
  id: number;
  organization_id: number;
  created_by: number | null;
  committed_by: number | null;
  /** The admins' names (joined from users), for the past-imports list. Null when the account is gone. */
  created_by_name: string | null;
  committed_by_name: string | null;
  source_name: string;
  file_name: string;
  default_hours: string;
  date_format: string;
  status: BatchStatus;
  counts: Counts;
  columns: { detected: Record<string, string>; unmapped: string[]; headers: string[] };
  progress_total: number;
  progress_done: number;
  result_created: number | null;
  result_updated: number | null;
  result_unchanged: number | null;
  result_failed: number | null;
  undone_count: number | null;
  attempts: number;
  error: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  committed_at: string | null;
  finished_at: string | null;
  undo_until: string | null;
  undone_at: string | null;
  discarded_at: string | null;
  /** Read-time: a preview past its expiry reads as 'expired' before the sweep marks it. */
  expired_now: boolean;
  undo_open: boolean;
}

export interface StagedRow {
  row_no: number;
  email: string | null;
  employee_id: string | null;
  name: string | null;
  course: string | null;
  completed_on: string | null;
  hours: string | null;
  score: string | null;
  provider: string | null;
  certificate_number: string | null;
  certificate_expiry: string | null;
  outcome: Outcome;
  reason: string | null;
  raw: Record<string, string>;
}

export interface WorkRow {
  id: number;
  user_id: number;
  course: string;
  completed_on: string;
  hours: string;
  score: string | null;
  provider: string;
  certificate_number: string | null;
  certificate_expiry: string | null;
  activity_key: string;
}

const BATCH_COLUMNS = sql`
  b.id, b.organization_id, b.created_by, b.committed_by, b.source_name, b.file_name,
  b.default_hours::text AS default_hours, b.date_format, b.status, b.counts, b.columns,
  b.progress_total, b.progress_done, b.result_created, b.result_updated, b.result_unchanged,
  b.result_failed, b.undone_count, b.attempts, b.error, b.created_at, b.updated_at, b.expires_at,
  b.committed_at, b.finished_at, b.undo_until, b.undone_at, b.discarded_at,
  (b.status = 'previewed' AND b.expires_at <= now()) AS expired_now,
  (b.undo_until IS NOT NULL AND b.undo_until > now()) AS undo_open,
  (SELECT NULLIF(TRIM(COALESCE(cu.first_name, '') || ' ' || COALESCE(cu.last_name, '')), '')
     FROM users cu WHERE cu.id = b.created_by) AS created_by_name,
  (SELECT NULLIF(TRIM(COALESCE(mu.first_name, '') || ' ' || COALESCE(mu.last_name, '')), '')
     FROM users mu WHERE mu.id = b.committed_by) AS committed_by_name`;

/** Staged rows written per INSERT: 15 parameters a row stays well under Postgres's 65,535. */
const INSERT_CHUNK = 1000;

/** The instant an imported day is stored at: noon India time, that day in every zone the product reads. */
export function dayInstantSql(day: string): SQL {
  return indiaWallClockSql(sql`(${day}::date + time '12:00')`);
}

/**
 * Every query for the learning history import (0132). Explicit columns,
 * orgScope on every tenant read and write. The job's own reads (by batch id,
 * across organisations) are marked as such: the batch row decides the
 * organisation, as an xAPI connection does.
 */
@Injectable()
export class HistoryImportRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /* ---------------- people and existing completions ---------------- */

  /**
   * D2: people of this organisation, active OR deactivated (history of leavers
   * is still history), never an anonymised one, whose email or employee id
   * appears in the file.
   */
  async findPeople(scope: OrgScope, emails: string[], employeeIds: string[]): Promise<Person[]> {
    const out: Person[] = [];
    const seen = new Set<number>();
    const run = async (where: SQL) => {
      const rows = await this.db.all<Person>(sql`
        SELECT u.id, lower(u.email) AS email, u.employee_id,
               NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS name
          FROM users u
         WHERE ${orgScope('u', scope)} AND u.anonymized_at IS NULL AND ${where}
      `);
      for (const r of rows) if (!seen.has(r.id)) { seen.add(r.id); out.push(r); }
    };
    for (let i = 0; i < emails.length; i += 5000) {
      const part = emails.slice(i, i + 5000);
      await run(sql`lower(u.email) = ANY(${toPgArray(part)}::text[])`);
    }
    for (let i = 0; i < employeeIds.length; i += 5000) {
      const part = employeeIds.slice(i, i + 5000).map((e) => e.toLowerCase());
      await run(sql`lower(trim(u.employee_id)) = ANY(${toPgArray(part)}::text[])`);
    }
    return out;
  }

  /** Imported completions already stored for these person + key pairs, with their score. */
  async findExisting(scope: OrgScope, pairs: Array<{ userId: number; key: string }>): Promise<Map<string, number | null>> {
    const out = new Map<string, number | null>();
    for (let i = 0; i < pairs.length; i += 5000) {
      const part = pairs.slice(i, i + 5000);
      const rows = await this.db.all<{ user_id: number; activity_id: string; score: number | null }>(sql`
        SELECT e.user_id, e.activity_id, e.score
          FROM external_completions e
          JOIN unnest(${toPgArray(part.map((p) => String(p.userId)))}::int[],
                      ${toPgArray(part.map((p) => p.key))}::text[]) AS k(user_id, activity_id)
            ON k.user_id = e.user_id AND k.activity_id = e.activity_id
         WHERE e.source = 'import' AND ${orgScope('e', scope)}
      `);
      for (const r of rows) out.set(`${r.user_id}|${r.activity_id}`, r.score === null ? null : Number(r.score));
    }
    return out;
  }

  /* ---------------- batches ---------------- */

  async createBatch(
    scope: OrgScope,
    input: {
      createdBy: number; sourceName: string; fileName: string; defaultHours: number; dateFormat: string;
      counts: Counts; columns: BatchRow['columns'];
    },
  ): Promise<number> {
    const [row] = await this.db.all<{ id: number }>(sql`
      INSERT INTO history_import_batches
        (organization_id, created_by, source_name, file_name, default_hours, date_format, counts, columns)
      VALUES (${scope.organizationId}, ${input.createdBy}, ${input.sourceName}, ${input.fileName},
              ${input.defaultHours}, ${input.dateFormat}, ${JSON.stringify(input.counts)}::jsonb,
              ${JSON.stringify(input.columns)}::jsonb)
      RETURNING id
    `);
    return row.id;
  }

  /** Stage the planned rows, in multi-row INSERTs. */
  async insertRows(scope: OrgScope, batchId: number, rows: Array<PlannedRow & { raw: Record<string, string> }>): Promise<void> {
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const values = rows.slice(i, i + INSERT_CHUNK).map((r) => sql`(
        ${batchId}, ${scope.organizationId}, ${r.rowNo}, ${r.userId}, ${r.email}, ${r.employeeId},
        ${r.course || null}, ${r.completedOn}::date, ${r.hours}, ${r.score}, ${r.provider},
        ${r.certificateNumber}, ${r.certificateExpiry}::date, ${r.key}, ${JSON.stringify(r.raw)}::jsonb,
        ${r.outcome}, ${r.reason})`);
      await this.db.run(sql`
        INSERT INTO history_import_rows
          (batch_id, organization_id, row_no, user_id, email, employee_id, course, completed_on, hours, score,
           provider, certificate_number, certificate_expiry, activity_key, raw, outcome, reason)
        VALUES ${sql.join(values, sql`, `)}
      `);
    }
  }

  async findBatch(scope: OrgScope, id: number): Promise<BatchRow | null> {
    const rows = await this.db.all<BatchRow>(sql`
      SELECT ${BATCH_COLUMNS} FROM history_import_batches b WHERE b.id = ${id} AND ${orgScope('b', scope)}
    `);
    return rows[0] ?? null;
  }

  /** The job's read: by id, across organisations (the batch decides the organisation). */
  async findBatchForJob(id: number): Promise<BatchRow | null> {
    const rows = await this.db.all<BatchRow>(sql`SELECT ${BATCH_COLUMNS} FROM history_import_batches b WHERE b.id = ${id}`);
    return rows[0] ?? null;
  }

  async listBatches(scope: OrgScope, limit: number, offset: number): Promise<{ rows: BatchRow[]; total: number }> {
    const rows = await this.db.all<BatchRow>(sql`
      SELECT ${BATCH_COLUMNS} FROM history_import_batches b
       WHERE ${orgScope('b', scope)}
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT ${limit} OFFSET ${offset}
    `);
    const [c] = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM history_import_batches b WHERE ${orgScope('b', scope)}
    `);
    return { rows, total: c?.n ?? 0 };
  }

  async listRows(
    scope: OrgScope,
    batchId: number,
    filter: { outcome?: Outcome; outcomes?: Outcome[]; limit: number; offset: number; problemsFirst?: boolean },
  ): Promise<{ rows: StagedRow[]; total: number }> {
    const where = sql`r.batch_id = ${batchId} AND ${orgScope('r', scope)}
      ${filter.outcome ? sql`AND r.outcome = ${filter.outcome}` : sql``}
      ${filter.outcomes?.length ? sql`AND r.outcome = ANY(${toPgArray(filter.outcomes)}::text[])` : sql``}`;
    const order = filter.problemsFirst
      ? sql`CASE r.outcome WHEN 'error' THEN 0 WHEN 'unmatched' THEN 1 WHEN 'skipped' THEN 2
                           WHEN 'duplicate' THEN 3 WHEN 'update' THEN 4 ELSE 5 END, r.row_no`
      : sql`r.row_no`;
    const rows = await this.db.all<StagedRow>(sql`
      SELECT r.row_no, r.email, r.employee_id,
             NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS name,
             r.course, r.completed_on, r.hours::text AS hours, r.score::text AS score, r.provider,
             r.certificate_number, r.certificate_expiry, r.outcome, r.reason, r.raw
        FROM history_import_rows r
        LEFT JOIN users u ON u.id = r.user_id
       WHERE ${where}
       ORDER BY ${order}
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const [c] = await this.db.all<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM history_import_rows r WHERE ${where}`);
    return { rows, total: c?.n ?? 0 };
  }

  /**
   * previewed -> importing, atomically: only a live preview can be committed,
   * and only once (a double click commits once).
   */
  async markImporting(scope: OrgScope, id: number, committedBy: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE history_import_batches b
         SET status = 'importing', committed_by = ${committedBy}, committed_at = now(), updated_at = now(),
             progress_total = (b.counts->>'ready')::int + (b.counts->>'updates')::int, progress_done = 0
       WHERE b.id = ${id} AND ${orgScope('b', scope)} AND b.status = 'previewed' AND b.expires_at > now()
      RETURNING b.id
    `);
    return rows.length > 0;
  }

  async markDiscarded(scope: OrgScope, id: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE history_import_batches b SET status = 'discarded', discarded_at = now(), updated_at = now()
       WHERE b.id = ${id} AND ${orgScope('b', scope)} AND b.status = 'previewed' AND b.expires_at > now()
      RETURNING b.id
    `);
    if (rows.length) await this.deleteRows(id);
    return rows.length > 0;
  }

  /** imported -> undoing, only inside the 30-day window (D5). */
  async markUndoing(scope: OrgScope, id: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE history_import_batches b SET status = 'undoing', updated_at = now(), attempts = 0
       WHERE b.id = ${id} AND ${orgScope('b', scope)} AND b.status = 'imported' AND b.undo_until > now()
      RETURNING b.id
    `);
    return rows.length > 0;
  }

  /** A job run starts: count the attempt and touch the heartbeat. Returns the attempts so far. */
  async startAttempt(id: number): Promise<number> {
    const [row] = await this.db.all<{ attempts: number }>(sql`
      UPDATE history_import_batches SET attempts = attempts + 1, updated_at = now()
       WHERE id = ${id} RETURNING attempts
    `);
    return row?.attempts ?? 0;
  }

  async heartbeat(id: number): Promise<void> {
    await this.db.run(sql`
      UPDATE history_import_batches b
         SET updated_at = now(),
             progress_done = (SELECT COUNT(*)::int FROM history_import_rows r
                               WHERE r.batch_id = b.id AND r.done AND r.outcome IN ('ready', 'update'))
       WHERE b.id = ${id}
    `);
  }

  /** The next rows still to write, oldest first. */
  async nextWork(batchId: number, limit: number): Promise<WorkRow[]> {
    return this.db.all<WorkRow>(sql`
      SELECT r.id, r.user_id, r.course, r.completed_on, r.hours::text AS hours, r.score::text AS score,
             r.provider, r.certificate_number, r.certificate_expiry, r.activity_key
        FROM history_import_rows r
       WHERE r.batch_id = ${batchId} AND NOT r.done AND r.outcome IN ('ready', 'update')
       ORDER BY r.id
       LIMIT ${limit}
    `);
  }

  /**
   * Write ONE row, in ONE transaction: claim the staged row (so a resumed or
   * second run never writes it twice), upsert the completion (first date kept,
   * best score kept, D4), build the companion course when the completion is
   * new, and record what happened. A crash mid-way rolls all of it back and
   * the resumed job finds the row still to do.
   */
  async writeRow(
    scope: OrgScope,
    batchId: number,
    row: WorkRow,
    committedBy: number | null,
  ): Promise<'created' | 'updated' | 'unchanged' | 'skipped'> {
    return this.db.transaction(async (tx) => {
      const q = async <T>(query: SQL): Promise<T[]> => ((await tx.execute(query)) as unknown as { rows: T[] }).rows;
      const claimed = await q<{ id: number }>(sql`
        UPDATE history_import_rows SET done = true WHERE id = ${row.id} AND NOT done RETURNING id
      `);
      if (!claimed.length) return 'skipped';
      const at = dayInstantSql(row.completed_on);
      const [ec] = await q<{ id: number; course_id: number | null; inserted: boolean; prev_score: string | null; score: string | null; completed_at: string; title: string; hours: string }>(sql`
        WITH prev AS (
          SELECT e.score FROM external_completions e
           WHERE e.user_id = ${row.user_id} AND e.activity_id = ${row.activity_key} AND e.source = 'import'
             AND ${orgScope('e', scope)}
        )
        INSERT INTO external_completions AS e
          (organization_id, user_id, connection_id, activity_id, title, provider_name, completed_at, hours, score,
           passed, source, import_batch_id, certificate_number, certificate_expiry)
        VALUES (${scope.organizationId}, ${row.user_id}, NULL, ${row.activity_key}, ${row.course}, ${row.provider},
                ${at}, ${row.hours}, ${row.score}, NULL, 'import', ${batchId}, ${row.certificate_number},
                ${row.certificate_expiry}::date)
        ON CONFLICT (organization_id, user_id, activity_id) WHERE source = 'import' DO UPDATE
          SET score = GREATEST(e.score, EXCLUDED.score),
              certificate_number = COALESCE(e.certificate_number, EXCLUDED.certificate_number),
              certificate_expiry = COALESCE(e.certificate_expiry, EXCLUDED.certificate_expiry)
        RETURNING e.id, e.course_id, (e.xmax = 0) AS inserted, (SELECT score FROM prev)::text AS prev_score,
                  e.score::text AS score, e.completed_at, e.title, e.hours::text AS hours
      `);
      if (ec.course_id === null) {
        const built = await q<{ course_id: number }>(companionCourseSql(scope, {
          completionId: ec.id,
          userId: row.user_id,
          title: ec.title,
          providerName: row.provider,
          minutes: Math.round(Number(ec.hours) * 60),
          completedAt: ec.completed_at,
          assignedBy: committedBy,
        }));
        if (built[0]) await tx.execute(linkCompanionSql(scope, ec.id, built[0].course_id));
      }
      const result: 'created' | 'updated' | 'unchanged' = ec.inserted
        ? 'created'
        : ec.score !== null && (ec.prev_score === null || Number(ec.score) > Number(ec.prev_score))
          ? 'updated'
          : 'unchanged';
      await tx.execute(sql`UPDATE history_import_rows SET result = ${result}, completion_id = ${ec.id} WHERE id = ${row.id}`);
      return result;
    });
  }

  /** A row that could not be written: counted as failed, never retried forever. */
  async markRowFailed(rowId: number): Promise<void> {
    await this.db.run(sql`
      UPDATE history_import_rows SET done = true, result = 'failed', reason = 'This row could not be saved.'
       WHERE id = ${rowId}
    `);
  }

  /**
   * The import is done: results from the rows, 30 days to undo (D5), and the
   * staged rows that were imported or duplicates are deleted (D8). Problem rows
   * stay for the error report until the batch's 7 days are up.
   */
  async finishImport(id: number): Promise<{ created: number; updated: number; unchanged: number; failed: number }> {
    const [r] = await this.db.all<{ created: number; updated: number; unchanged: number; failed: number }>(sql`
      SELECT COUNT(*) FILTER (WHERE result = 'created')::int AS created,
             COUNT(*) FILTER (WHERE result = 'updated')::int AS updated,
             COUNT(*) FILTER (WHERE result = 'unchanged')::int AS unchanged,
             COUNT(*) FILTER (WHERE result = 'failed')::int AS failed
        FROM history_import_rows WHERE batch_id = ${id} AND outcome IN ('ready', 'update')
    `);
    await this.db.run(sql`
      UPDATE history_import_batches
         SET status = 'imported', finished_at = now(), updated_at = now(), undo_until = now() + interval '30 days',
             progress_done = progress_total, result_created = ${r.created}, result_updated = ${r.updated},
             result_unchanged = ${r.unchanged}, result_failed = ${r.failed}, error = NULL
       WHERE id = ${id} AND status = 'importing'
    `);
    await this.db.run(sql`
      DELETE FROM history_import_rows WHERE batch_id = ${id} AND outcome IN ('ready', 'update', 'duplicate')
    `);
    return r;
  }

  async markFailed(id: number, error: string): Promise<void> {
    await this.db.run(sql`
      UPDATE history_import_batches SET status = 'failed', error = ${error}, finished_at = now(), updated_at = now()
       WHERE id = ${id} AND status IN ('importing', 'undoing')
    `);
  }

  /**
   * D5: delete, in chunks, the External completions this batch CREATED (never
   * ones it only updated). Their companion course goes with each (ON DELETE
   * CASCADE), and with the course its module, lesson, assignment and lesson
   * completion. Returns how many were deleted in this chunk.
   */
  async undoChunk(scope: OrgScope, batchId: number, limit: number): Promise<number> {
    const rows = await this.db.all<{ id: number }>(sql`
      DELETE FROM external_completions e
       WHERE e.id IN (
         SELECT x.id FROM external_completions x
          WHERE x.import_batch_id = ${batchId} AND x.source = 'import' AND ${orgScope('x', scope)}
          LIMIT ${limit})
      RETURNING e.id
    `);
    return rows.length;
  }

  async finishUndo(id: number, deleted: number): Promise<void> {
    await this.db.run(sql`
      UPDATE history_import_batches
         SET status = 'undone', undone_at = now(), updated_at = now(),
             undone_count = COALESCE(undone_count, 0) + ${deleted}, error = NULL
       WHERE id = ${id} AND status = 'undoing'
    `);
  }

  async addUndone(id: number, deleted: number): Promise<void> {
    await this.db.run(sql`
      UPDATE history_import_batches SET undone_count = COALESCE(undone_count, 0) + ${deleted}, updated_at = now()
       WHERE id = ${id}
    `);
  }

  async deleteRows(batchId: number): Promise<void> {
    await this.db.run(sql`DELETE FROM history_import_rows WHERE batch_id = ${batchId}`);
  }

  /* ---------------- housekeeping (worker, across organisations) ---------------- */

  /** Jobs whose heartbeat stopped: a worker died mid-run, or the job was never queued. */
  async staleRunning(olderThanMinutes: number): Promise<Array<{ id: number; status: 'importing' | 'undoing'; attempts: number }>> {
    return this.db.all(sql`
      SELECT id, status, attempts FROM history_import_batches
       WHERE status IN ('importing', 'undoing')
         AND updated_at < now() - (${olderThanMinutes} * interval '1 minute')
       ORDER BY id LIMIT 100
    `);
  }

  /**
   * D8: previews past their 7 days become 'expired', and every staged row of a
   * batch past its 7 days is deleted (a finished import's problem rows too).
   */
  async expireOld(): Promise<{ expired: number; rowsDeleted: number }> {
    const expired = await this.db.all<{ id: number }>(sql`
      UPDATE history_import_batches SET status = 'expired', updated_at = now()
       WHERE status = 'previewed' AND expires_at <= now()
      RETURNING id
    `);
    const deleted = await this.db.all<{ id: number }>(sql`
      DELETE FROM history_import_rows r
       WHERE r.id IN (
         SELECT r2.id FROM history_import_rows r2
           JOIN history_import_batches b ON b.id = r2.batch_id
          WHERE b.expires_at <= now() AND b.status NOT IN ('importing', 'undoing')
          LIMIT 20000)
      RETURNING r.id
    `);
    return { expired: expired.length, rowsDeleted: deleted.length };
  }

  /** The name the Activity Log shows for the admin who committed. */
  async actorOf(userId: number | null): Promise<{ userId: number; firstName?: string; lastName?: string } | null> {
    if (!userId) return null;
    const [u] = await this.db.all<{ first_name: string | null; last_name: string | null }>(sql`
      SELECT first_name, last_name FROM users WHERE id = ${userId}
    `);
    return u ? { userId, firstName: u.first_name ?? undefined, lastName: u.last_name ?? undefined } : { userId };
  }
}

/**
 * A text[] / int[] literal for `= ANY(...)` and `unnest(...)`: interpolating a
 * JS array into Drizzle's `sql` gives a row constructor, not an array
 * (`database/id-list.ts`). One parameter, quoted per element.
 */
export function toPgArray(values: string[]): string {
  return `{${values.map((v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}
