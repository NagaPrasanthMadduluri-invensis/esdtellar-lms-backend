import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';

import { createOrgScope } from '@/database/org-scope';

import type { BatchRow, WorkRow } from './history-import.repository';
import { HistoryImportService, MAX_ATTEMPTS } from './history-import.service';

const scope = createOrgScope(7, 1);
const admin = { userId: 5 } as never;

function batch(over: Partial<BatchRow> = {}): BatchRow {
  return {
    id: 1, organization_id: 7, created_by: 5, committed_by: 5, created_by_name: 'Priya Admin', committed_by_name: 'Ravi Admin',
    source_name: 'Legacy', file_name: 'f.csv',
    default_hours: '0', date_format: 'DMY', status: 'importing',
    counts: { rows: 3, ready: 2, updates: 1, duplicates: 0, unmatched: 0, skipped: 0, errors: 0 },
    columns: { detected: {}, unmapped: [], headers: [] }, progress_total: 3, progress_done: 0,
    result_created: null, result_updated: null, result_unchanged: null, result_failed: null, undone_count: null,
    attempts: 0, error: null, created_at: '', updated_at: '', expires_at: '', committed_at: null, finished_at: null,
    undo_until: null, undone_at: null, discarded_at: null, expired_now: false, undo_open: false, ...over,
  };
}

const work = (id: number): WorkRow => ({
  id, user_id: 10, course: `C${id}`, completed_on: '2025-01-01', hours: '1', score: null, provider: 'Legacy',
  certificate_number: null, certificate_expiry: null, activity_key: `import:k${id}:2025-01-01`,
});

function setup(state: { batch: BatchRow; rows: WorkRow[]; failOn?: number }) {
  const done = new Set<number>();
  const written: number[] = [];
  const repo = {
    findBatchForJob: jest.fn(async () => state.batch),
    findBatch: jest.fn(async () => state.batch),
    startAttempt: jest.fn(async () => ++state.batch.attempts),
    nextWork: jest.fn(async (_id: number, limit: number) => state.rows.filter((r) => !done.has(r.id)).slice(0, limit)),
    writeRow: jest.fn(async (_s: unknown, _b: number, row: WorkRow) => {
      if (row.id === state.failOn) throw new Error('boom with priya@x.test');
      if (done.has(row.id)) return 'skipped';
      done.add(row.id);
      written.push(row.id);
      return 'created';
    }),
    markRowFailed: jest.fn(async (id: number) => { done.add(id); }),
    heartbeat: jest.fn(async () => undefined),
    finishImport: jest.fn(async () => { state.batch.status = 'imported'; return { created: written.length, updated: 0, unchanged: 0, failed: 0 }; }),
    markFailed: jest.fn(async () => { state.batch.status = 'failed'; }),
    undoChunk: jest.fn(),
    addUndone: jest.fn(),
    finishUndo: jest.fn(async () => { state.batch.status = 'undone'; }),
    actorOf: jest.fn(async () => ({ userId: 5 })),
    markImporting: jest.fn(async () => true),
    markUndoing: jest.fn(async () => true),
    staleRunning: jest.fn(async () => []),
    expireOld: jest.fn(async () => ({ expired: 0, rowsDeleted: 0 })),
  };
  const queue = { send: jest.fn(async () => undefined) };
  const activity = { record: jest.fn(async () => undefined) };
  const orgs = { getPlatformOrganizationId: () => 1 };
  const service = new HistoryImportService(repo as never, queue as never, activity as never, orgs as never);
  return { service, repo, queue, activity, written, done };
}

describe('HistoryImportService job', () => {
  it('writes every row once, records counts-only activity, and a second run writes nothing (idempotent)', async () => {
    const s = setup({ batch: batch(), rows: [work(1), work(2), work(3)] });
    expect(await s.service.process({ batchId: 1, action: 'import' })).toBe('imported');
    expect(s.written).toEqual([1, 2, 3]);
    expect(s.activity.record).toHaveBeenCalledWith(scope, expect.objectContaining({ type: 'history_import.committed', subjectId: 1 }));
    const detail = (s.activity.record.mock.calls[0] as unknown[])[1] as { detail: string };
    expect(detail.detail).not.toMatch(/@|C1/);
    // The same job delivered again: the batch is no longer importing, nothing is written.
    expect(await s.service.process({ batchId: 1, action: 'import' })).toBe('imported');
    expect(s.repo.writeRow).toHaveBeenCalledTimes(3);
  });

  it('resumes after a crash: rows already written are not written again', async () => {
    const s = setup({ batch: batch(), rows: [work(1), work(2), work(3)] });
    s.done.add(1); // written before the worker died
    await s.service.process({ batchId: 1, action: 'import' });
    expect(s.written).toEqual([2, 3]);
  });

  it('a row that cannot be saved is marked failed (no cell in the log) and the rest still import', async () => {
    const s = setup({ batch: batch(), rows: [work(1), work(2)], failOn: 1 });
    const warn = jest.spyOn((s.service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    await s.service.process({ batchId: 1, action: 'import' });
    expect(s.repo.markRowFailed).toHaveBeenCalledWith(1);
    expect(s.written).toEqual([2]);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('priya');
  });

  it('gives up after MAX_ATTEMPTS runs and marks the batch failed', async () => {
    const s = setup({ batch: batch({ attempts: MAX_ATTEMPTS }), rows: [work(1)] });
    expect(await s.service.process({ batchId: 1, action: 'import' })).toBe('failed');
    expect(s.repo.writeRow).not.toHaveBeenCalled();
  });

  it('undo deletes in chunks until none are left, then records the count', async () => {
    const s = setup({ batch: batch({ status: 'undoing' }), rows: [] });
    s.repo.undoChunk.mockResolvedValueOnce(500).mockResolvedValueOnce(20).mockResolvedValueOnce(0);
    expect(await s.service.process({ batchId: 1, action: 'undo' })).toBe('undone');
    expect(s.repo.addUndone).toHaveBeenCalledTimes(2);
    expect(s.activity.record).toHaveBeenCalledWith(scope, expect.objectContaining({ type: 'history_import.undone', detail: 'Learning history import undone: 520 removed' }));
  });

  it('housekeeping resends stalled runs', async () => {
    const s = setup({ batch: batch(), rows: [] });
    s.repo.staleRunning.mockResolvedValueOnce([{ id: 4, status: 'importing', attempts: 1 }, { id: 5, status: 'undoing', attempts: 1 }] as never);
    expect(await s.service.housekeeping()).toEqual({ resent: 2, expired: 0, rowsDeleted: 0 });
    expect(s.queue.send).toHaveBeenCalledWith({ batchId: 4, action: 'import' });
    expect(s.queue.send).toHaveBeenCalledWith({ batchId: 5, action: 'undo' });
  });
});

describe('HistoryImportService commit / discard / undo', () => {
  it('commit: 404 unknown, 409 not previewed or expired, 422 nothing to import, else queued', async () => {
    const s = setup({ batch: batch({ status: 'previewed' }), rows: [] });
    s.repo.findBatch.mockResolvedValueOnce(null as never);
    await expect(s.service.commit(scope, admin, 1)).rejects.toBeInstanceOf(NotFoundException);
    s.repo.findBatch.mockResolvedValueOnce(batch({ status: 'imported' }));
    await expect(s.service.commit(scope, admin, 1)).rejects.toBeInstanceOf(ConflictException);
    s.repo.findBatch.mockResolvedValueOnce(batch({ status: 'previewed', expired_now: true }));
    await expect(s.service.commit(scope, admin, 1)).rejects.toBeInstanceOf(ConflictException);
    s.repo.findBatch.mockResolvedValueOnce(batch({ status: 'previewed', counts: { rows: 1, ready: 0, updates: 0, duplicates: 1, unmatched: 0, skipped: 0, errors: 0 } }));
    await expect(s.service.commit(scope, admin, 1)).rejects.toBeInstanceOf(UnprocessableEntityException);
    await s.service.commit(scope, admin, 1);
    expect(s.queue.send).toHaveBeenCalledWith({ batchId: 1, action: 'import' });
  });

  it('undo: 409 IMPORT_NOT_IMPORTED or IMPORT_UNDO_EXPIRED', async () => {
    const s = setup({ batch: batch({ status: 'previewed' }), rows: [] });
    await expect(s.service.undo(scope, 1)).rejects.toMatchObject({ response: { code: 'IMPORT_NOT_IMPORTED' } });
    s.repo.findBatch.mockResolvedValueOnce(batch({ status: 'imported', undo_open: false }));
    await expect(s.service.undo(scope, 1)).rejects.toMatchObject({ response: { code: 'IMPORT_UNDO_EXPIRED' } });
    s.repo.findBatch.mockResolvedValueOnce(batch({ status: 'imported', undo_open: true }));
    await s.service.undo(scope, 1);
    expect(s.queue.send).toHaveBeenCalledWith({ batchId: 1, action: 'undo' });
  });

  it('a batch carries who checked and who imported it, and a failed batch has no undo date', async () => {
    const s = setup({ batch: batch({ status: 'imported', result_created: 2, result_updated: 1, result_unchanged: 0, result_failed: 0, undo_until: 'U', finished_at: 'F' }), rows: [] });
    const { batch: out } = await s.service.get(scope, 1);
    expect(out).toMatchObject({ created_by_name: 'Priya Admin', committed_by_name: 'Ravi Admin', undo_until: 'U', finished_at: 'F' });
    expect(out.result).toEqual({ created: 2, updated: 1, unchanged: 0, failed: 0, undone: 0 });
    s.repo.findBatch.mockResolvedValueOnce(batch({ status: 'failed', undo_until: 'U', error: 'Stopped.', result_created: null }));
    const { batch: failed } = await s.service.get(scope, 1);
    expect(failed).toMatchObject({ status: 'failed', undo_until: null, error: 'Stopped.', result: null });
  });
});
