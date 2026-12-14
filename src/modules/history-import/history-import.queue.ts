import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PgBoss } from 'pg-boss';

import { nativeRequire } from '@/modules/ai-tutor/ingest/native-require';

/** One job per commit or undo of a batch (contract D3, D5). */
export const HISTORY_IMPORT_QUEUE = 'history-import';
/** Every 10 minutes: resume stalled jobs, expire old previews and their staged rows (D8). */
export const HISTORY_IMPORT_HOUSEKEEPING_QUEUE = 'history-import-housekeeping';

export interface HistoryImportJob {
  batchId: number;
  action: 'import' | 'undo';
}

/**
 * Sends the import and undo jobs. The API process sends through its own small
 * pg-boss client started on first use (the TutorIngestQueue pattern); the
 * worker attaches its running instance instead. Never throws: if pg-boss
 * cannot be reached the batch stays 'importing' (or 'undoing') with a stale
 * heartbeat, and the worker's housekeeping sends it again within minutes.
 */
@Injectable()
export class HistoryImportQueue implements OnApplicationShutdown {
  private readonly logger = new Logger('HistoryImportQueue');
  private attached: PgBoss | null = null;
  private sender: Promise<PgBoss | null> | null = null;
  private senderRetryAt = 0;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(private readonly config: ConfigService) {}

  static async ensureQueue(boss: PgBoss): Promise<void> {
    await boss.createQueue(HISTORY_IMPORT_QUEUE, {
      // One queued + one active per batch and action: a resend while it runs queues at most one more.
      policy: 'stately',
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      // 50,000 rows is a few minutes; a hung run must end so the retry resumes it.
      expireInSeconds: 60 * 60,
      deleteAfterSeconds: 7 * 24 * 3600,
    });
  }

  attachBoss(boss: PgBoss): void {
    this.attached = boss;
  }

  private async boss(): Promise<PgBoss | null> {
    if (this.attached) return this.attached;
    if (!this.sender) {
      if (Date.now() < this.senderRetryAt) return null;
      this.sender = this.startSender().catch((error: unknown) => {
        this.logger.warn(`History import queue unavailable (housekeeping will resend): ${String(error)}`);
        this.sender = null;
        this.senderRetryAt = Date.now() + 60_000;
        return null;
      });
    }
    return this.sender;
  }

  private async startSender(): Promise<PgBoss> {
    const { PgBoss: PgBossClass } = nativeRequire<typeof import('pg-boss')>('pg-boss');
    const boss = new PgBossClass({
      connectionString: this.config.getOrThrow<string>('database.url'),
      ssl: this.config.get<boolean>('database.ssl')
        ? { rejectUnauthorized: this.config.get<boolean>('database.sslRejectUnauthorized') ?? true }
        : false,
      schema: 'pgboss',
      max: 1,
      supervise: false,
      schedule: false,
    });
    boss.on('error', (error: Error) => this.logger.warn(`pg-boss: ${error.message}`));
    await boss.start();
    await HistoryImportQueue.ensureQueue(boss);
    return boss;
  }

  /** Queue one run. Resolves when sent (or given up on); never rejects. */
  send(job: HistoryImportJob): Promise<void> {
    const p: Promise<void> = (async () => {
      const boss = await this.boss();
      if (!boss) return;
      await boss.send(HISTORY_IMPORT_QUEUE, job, { singletonKey: `${job.action}:${job.batchId}` });
    })()
      .catch((error: unknown) => this.logger.warn(`Could not queue history ${job.action} ${job.batchId}: ${String(error)}`))
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
    return p;
  }

  async drain(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.drain();
    if (this.attached || !this.sender) return;
    const boss = await this.sender;
    this.sender = null;
    if (boss) await boss.stop({ graceful: false, close: true }).catch(() => undefined);
  }
}
