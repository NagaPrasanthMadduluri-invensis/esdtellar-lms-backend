import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import { createOrgScope, type OrgScope } from '@/database/org-scope';
import { ActivityService } from '@/modules/activity/activity.service';
import { OrganizationsService } from '@/modules/organizations/organizations.service';
import { localDay } from '@/tz';

import { ERROR_REPORT_HEADER, errorReportLine, toCsv } from './history-csv';
import { COLUMN_KEYS, ImportFileError, mapColumns, pick, readTable } from './history-file';
import { HistoryImportQueue, type HistoryImportJob } from './history-import.queue';
import { HistoryImportRepository, type BatchRow, type StagedRow } from './history-import.repository';
import { DATE_FORMATS, parseRow, parseScore, scoreColumnIsFraction, type DateFormat } from './history-parse';
import { countOutcomes, existingKey, indexPeople, OUTCOME_ORDER, OUTCOMES, planRows, type Outcome } from './history-plan';

/** Rows in the preview's sample (problems first). */
export const SAMPLE_SIZE = 50;
/** Rows written per round before the heartbeat and progress are saved. */
const WORK_CHUNK = 250;
/** Completions deleted per statement on undo. */
const UNDO_CHUNK = 500;
/** A run whose heartbeat is older than this is presumed dead and sent again. */
export const STALE_MINUTES = 15;
/** After this many runs a batch is marked failed instead of being sent again. */
export const MAX_ATTEMPTS = 5;
export const MAX_SOURCE_NAME = 80;

export interface PreviewInput {
  file?: { buffer: Buffer; originalname: string; size: number } | null;
  source_name?: string;
  default_hours?: string | number;
  date_format?: string;
  mapping?: string;
}

const bad = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  new BadRequestException({ message, code, ...extra });

/**
 * Learning history import (0128, contract D1 to D9). An admin uploads the
 * export of a company's old LMS; a dry run parses, validates and matches it
 * (nothing written but the staged rows), the commit runs as a pg-boss job,
 * and each accepted row becomes an External completion with `source =
 * 'import'` and its companion course — no certificate, Points, email or
 * notification (D1). Logs carry batch ids and counts only, never a cell.
 */
@Injectable()
export class HistoryImportService {
  private readonly logger = new Logger('HistoryImport');

  constructor(
    private readonly repository: HistoryImportRepository,
    private readonly queue: HistoryImportQueue,
    private readonly activity: ActivityService,
    private readonly organizations: OrganizationsService,
  ) {}

  /* ===================== preview (dry run) ===================== */

  async preview(scope: OrgScope, admin: AuthenticatedUser, input: PreviewInput, today = localDay()) {
    const sourceName = (input.source_name ?? '').replace(/\s+/g, ' ').trim();
    if (!sourceName) throw new BadRequestException({ message: 'Name the system these records come from.', errors: { source_name: ['Name the system these records come from.'] } });
    if (sourceName.length > MAX_SOURCE_NAME) {
      throw new BadRequestException({ message: `The source name can be at most ${MAX_SOURCE_NAME} characters.`, errors: { source_name: [`At most ${MAX_SOURCE_NAME} characters.`] } });
    }
    const rawHours = input.default_hours === undefined || input.default_hours === '' ? 0 : Number(input.default_hours);
    if (!Number.isFinite(rawHours) || rawHours < 0 || rawHours > 1000) {
      throw new BadRequestException({ message: 'Default hours must be a number from 0 to 1000.', errors: { default_hours: ['A number from 0 to 1000.'] } });
    }
    const defaultHours = Math.round(rawHours * 100) / 100;
    const dateFormat = (input.date_format ?? 'DMY').toUpperCase();
    if (!(DATE_FORMATS as readonly string[]).includes(dateFormat)) {
      throw new BadRequestException({ message: 'date_format must be DMY, MDY or YMD.', errors: { date_format: ['DMY, MDY or YMD.'] } });
    }
    let mapping: Record<string, string | null> | null = null;
    if (input.mapping !== undefined && input.mapping !== '') {
      try {
        const parsed: unknown = JSON.parse(input.mapping);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        mapping = parsed as Record<string, string | null>;
      } catch {
        throw new BadRequestException({ message: 'mapping must be a JSON object of column names.', errors: { mapping: ['A JSON object.'] } });
      }
    }
    if (!input.file || !input.file.buffer) throw bad('IMPORT_FILE_INVALID', 'Choose a CSV or Excel (.xlsx) file to upload.');
    const fileName = (input.file.originalname || 'upload').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 160);

    let table: ReturnType<typeof readTable>;
    let columns: ReturnType<typeof mapColumns>;
    try {
      table = readTable(input.file.buffer, fileName);
      columns = mapColumns(table.headers, mapping);
    } catch (error) {
      if (error instanceof ImportFileError) throw bad(error.code, error.message, error.extra);
      throw error;
    }

    // Parse every row (the score column is read whole first, for D7's 0-1 rule).
    const cells = table.rows.map((r) => pick(r, columns));
    const scoreIsFraction = scoreColumnIsFraction(cells.map((c) => parseScore(c.score)));
    const parsed = cells.map((c, i) =>
      parseRow(i + 2, c, { dateFormat: dateFormat as DateFormat, defaultHours, sourceName, today, scoreIsFraction }),
    );

    // Match people and look up what is already imported.
    const emails = [...new Set(parsed.map((p) => p.email).filter((e): e is string => !!e))];
    const empIds = [...new Set(parsed.map((p) => p.employeeId).filter((e): e is string => !!e))];
    const people = indexPeople(await this.repository.findPeople(scope, emails, empIds));
    const pairs: Array<{ userId: number; key: string }> = [];
    for (const p of parsed) {
      if (!p.key) continue;
      const byEmail = p.email ? people.byEmail.get(p.email) : undefined;
      const byEmp = p.employeeId ? people.byEmployeeId.get(p.employeeId.toLowerCase()) ?? [] : [];
      for (const who of [byEmail, ...byEmp]) if (who) pairs.push({ userId: who.id, key: p.key });
    }
    const existing = await this.repository.findExisting(scope, dedupePairs(pairs));
    const planned = planRows(parsed, people, existing);
    const counts = countOutcomes(planned);

    const batchId = await this.repository.createBatch(scope, {
      createdBy: admin.userId,
      sourceName,
      fileName,
      defaultHours,
      dateFormat,
      counts,
      columns: { detected: columns.detected as Record<string, string>, unmapped: columns.unmapped, headers: columns.headers },
    });
    await this.repository.insertRows(
      scope,
      batchId,
      planned.map((p, i) => ({ ...p, raw: rawOf(cells[i]) })),
    );

    const sample = [...planned]
      .sort((a, b) => OUTCOME_ORDER[a.outcome] - OUTCOME_ORDER[b.outcome] || a.rowNo - b.rowNo)
      .slice(0, SAMPLE_SIZE)
      .map((p) => ({
        row: p.rowNo,
        email: p.email,
        employee_id: p.employeeId,
        name: p.name,
        course: p.course || null,
        completed_on: p.completedOn,
        hours: p.hours,
        score: p.score,
        provider: p.provider,
        outcome: p.outcome,
        reason: p.reason,
      }));
    this.logger.log(`Batch ${batchId} previewed: ${counts.rows} rows, ${counts.ready} ready, ${counts.updates} updates.`);
    const batch = await this.repository.findBatch(scope, batchId);
    return { batch: { ...toBatch(batch!), sample } };
  }

  /* ===================== reads ===================== */

  private async batchOr404(scope: OrgScope, id: number): Promise<BatchRow> {
    const b = await this.repository.findBatch(scope, id);
    if (!b) throw new NotFoundException('Import not found');
    return b;
  }

  async get(scope: OrgScope, id: number) {
    return { batch: toBatch(await this.batchOr404(scope, id)) };
  }

  async list(scope: OrgScope, q: { limit?: number; offset?: number }) {
    const limit = Math.min(100, Math.max(1, q.limit ?? 20));
    const offset = Math.max(0, q.offset ?? 0);
    const { rows, total } = await this.repository.listBatches(scope, limit, offset);
    return { batches: rows.map(toBatch), total };
  }

  async rows(scope: OrgScope, id: number, q: { outcome?: string; limit?: number; offset?: number }) {
    if (q.outcome && !(OUTCOMES as readonly string[]).includes(q.outcome)) {
      throw new BadRequestException(`outcome must be one of: ${OUTCOMES.join(', ')}`);
    }
    await this.batchOr404(scope, id);
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const offset = Math.max(0, q.offset ?? 0);
    const { rows, total } = await this.repository.listRows(scope, id, {
      outcome: q.outcome as Outcome | undefined,
      limit,
      offset,
    });
    return { rows: rows.map(toRow), total };
  }

  /** D9: the rows that were not imported, with why, CSV-injection safe. */
  async errorsCsv(scope: OrgScope, id: number): Promise<{ fileName: string; csv: string }> {
    await this.batchOr404(scope, id);
    const lines: unknown[][] = [];
    for (let offset = 0; ; offset += 5000) {
      const { rows } = await this.repository.listRows(scope, id, {
        outcomes: ['error', 'unmatched', 'skipped'],
        limit: 5000,
        offset,
      });
      lines.push(...rows.map(errorReportLine));
      if (rows.length < 5000) break;
    }
    return { fileName: `history-import-${id}-problems.csv`, csv: toCsv(ERROR_REPORT_HEADER, lines) };
  }

  /* ===================== commit, discard, undo ===================== */

  async commit(scope: OrgScope, admin: AuthenticatedUser, id: number) {
    const b = await this.batchOr404(scope, id);
    if (b.status !== 'previewed' || b.expired_now) {
      throw new ConflictException({ message: 'This import can no longer be started. Upload the file again to preview it.', code: 'IMPORT_NOT_PREVIEWED' });
    }
    if (b.counts.ready + b.counts.updates === 0) {
      throw new UnprocessableEntityException({ message: 'Nothing in this file can be imported.', code: 'IMPORT_NOTHING_TO_IMPORT' });
    }
    if (!(await this.repository.markImporting(scope, id, admin.userId))) {
      throw new ConflictException({ message: 'This import can no longer be started. Upload the file again to preview it.', code: 'IMPORT_NOT_PREVIEWED' });
    }
    await this.queue.send({ batchId: id, action: 'import' });
    return { batch: toBatch((await this.repository.findBatch(scope, id))!) };
  }

  async discard(scope: OrgScope, id: number) {
    const b = await this.batchOr404(scope, id);
    if (b.status !== 'previewed' || b.expired_now || !(await this.repository.markDiscarded(scope, id))) {
      throw new ConflictException({ message: 'Only an import that has not been started can be discarded.', code: 'IMPORT_NOT_PREVIEWED' });
    }
    return { batch: toBatch((await this.repository.findBatch(scope, id))!) };
  }

  async undo(scope: OrgScope, id: number) {
    const b = await this.batchOr404(scope, id);
    if (b.status !== 'imported') {
      throw new ConflictException({ message: 'Only a finished import can be undone.', code: 'IMPORT_NOT_IMPORTED' });
    }
    if (!b.undo_open || !(await this.repository.markUndoing(scope, id))) {
      throw new ConflictException({ message: 'An import can be undone for 30 days. This one is older.', code: 'IMPORT_UNDO_EXPIRED' });
    }
    await this.queue.send({ batchId: id, action: 'undo' });
    return { batch: toBatch((await this.repository.findBatch(scope, id))!) };
  }

  /* ===================== the job (worker; e2e calls it directly) ===================== */

  /**
   * Run one job. Safe to run again at any point (a retry, the housekeeping
   * resend, or two at once): each row is claimed and written in its own
   * transaction, and undo deletes by batch id. Returns the batch's status.
   */
  async process(job: HistoryImportJob): Promise<string> {
    const b = await this.repository.findBatchForJob(job.batchId);
    if (!b) return 'missing';
    const expected = job.action === 'import' ? 'importing' : 'undoing';
    if (b.status !== expected) return b.status;
    const attempts = await this.repository.startAttempt(b.id);
    if (attempts > MAX_ATTEMPTS) {
      await this.repository.markFailed(b.id, job.action === 'import'
        ? 'The import stopped repeatedly and was given up. Rows already imported stay.'
        : 'Undo stopped repeatedly and was given up. Try again later.');
      this.logger.warn(`Batch ${b.id} ${job.action} failed after ${MAX_ATTEMPTS} attempts.`);
      return 'failed';
    }
    const scope = createOrgScope(b.organization_id, this.organizations.getPlatformOrganizationId());
    return job.action === 'import' ? this.runImport(scope, b) : this.runUndo(scope, b);
  }

  private async runImport(scope: OrgScope, b: BatchRow): Promise<string> {
    for (;;) {
      const work = await this.repository.nextWork(b.id, WORK_CHUNK);
      if (!work.length) break;
      for (const row of work) {
        try {
          await this.repository.writeRow(scope, b.id, row, b.committed_by);
        } catch (error) {
          // The row's values never reach the log: its id and the error's class only.
          this.logger.warn(`Batch ${b.id} row ${row.id} could not be saved (${error instanceof Error ? error.name : 'error'}).`);
          await this.repository.markRowFailed(row.id);
        }
      }
      await this.repository.heartbeat(b.id);
    }
    const r = await this.repository.finishImport(b.id);
    this.logger.log(`Batch ${b.id} imported: ${r.created} created, ${r.updated} updated, ${r.unchanged} unchanged, ${r.failed} failed.`);
    void this.activity.record(scope, {
      type: 'history_import.committed',
      detail: `Learning history imported: ${r.created} added, ${r.updated} updated, ${r.failed} not saved`,
      actor: await this.repository.actorOf(b.committed_by),
      subjectType: 'history_import',
      subjectId: b.id,
    });
    return 'imported';
  }

  private async runUndo(scope: OrgScope, b: BatchRow): Promise<string> {
    let deleted = 0;
    for (;;) {
      const n = await this.repository.undoChunk(scope, b.id, UNDO_CHUNK);
      if (n === 0) break;
      deleted += n;
      await this.repository.addUndone(b.id, n);
    }
    await this.repository.finishUndo(b.id, 0);
    const total = (b.undone_count ?? 0) + deleted;
    this.logger.log(`Batch ${b.id} undone: ${total} completions removed.`);
    void this.activity.record(scope, {
      type: 'history_import.undone',
      detail: `Learning history import undone: ${total} removed`,
      actor: await this.repository.actorOf(b.committed_by),
      subjectType: 'history_import',
      subjectId: b.id,
    });
    return 'undone';
  }

  /**
   * Every 10 minutes on the worker: send again any run whose heartbeat stopped
   * (a worker crash, or a send the API could not make), and expire previews
   * and staged rows past their 7 days (D8).
   */
  async housekeeping(): Promise<{ resent: number; expired: number; rowsDeleted: number }> {
    let resent = 0;
    for (const s of await this.repository.staleRunning(STALE_MINUTES)) {
      await this.queue.send({ batchId: s.id, action: s.status === 'importing' ? 'import' : 'undo' });
      resent++;
    }
    const { expired, rowsDeleted } = await this.repository.expireOld();
    if (resent || expired || rowsDeleted) {
      this.logger.log(`Housekeeping: ${resent} resent, ${expired} previews expired, ${rowsDeleted} staged rows deleted.`);
    }
    return { resent, expired, rowsDeleted };
  }
}

function dedupePairs(pairs: Array<{ userId: number; key: string }>) {
  const seen = new Set<string>();
  return pairs.filter((p) => {
    const k = existingKey(p.userId, p.key);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The cells as the file had them, for the error report (our columns only, never the rest of the row). */
function rawOf(cells: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of COLUMN_KEYS) if (cells[k]) out[k] = cells[k].slice(0, 500);
  return out;
}

const num = (v: string | null) => (v === null ? null : Number(v));

function toRow(r: StagedRow) {
  return {
    row: r.row_no,
    email: r.email,
    employee_id: r.employee_id,
    name: r.name,
    course: r.course,
    completed_on: r.completed_on,
    hours: num(r.hours),
    score: num(r.score),
    provider: r.provider,
    outcome: r.outcome,
    reason: r.reason,
  };
}

function toBatch(b: BatchRow) {
  const status = b.expired_now ? 'expired' : b.status;
  const done = b.status === 'imported' || b.status === 'undoing' || b.status === 'undone' || (b.status === 'failed' && b.result_created !== null);
  return {
    id: b.id,
    source_name: b.source_name,
    file_name: b.file_name,
    status,
    created_at: b.created_at,
    expires_at: b.expires_at,
    default_hours: Number(b.default_hours),
    date_format: b.date_format,
    counts: b.counts,
    columns: b.columns,
    progress: { done: b.progress_done, total: b.progress_total },
    result: done
      ? {
          created: b.result_created ?? 0,
          updated: b.result_updated ?? 0,
          unchanged: b.result_unchanged ?? 0,
          failed: b.result_failed ?? 0,
          undone: b.undone_count ?? 0,
        }
      : null,
    // Who checked the file and who started the import (admins' names; shown to admins only).
    created_by_name: b.created_by_name,
    committed_by_name: b.committed_by_name,
    committed_at: b.committed_at,
    finished_at: b.finished_at,
    undo_until: b.status === 'imported' ? b.undo_until : null,
    undone_at: b.undone_at,
    error: b.error,
  };
}
