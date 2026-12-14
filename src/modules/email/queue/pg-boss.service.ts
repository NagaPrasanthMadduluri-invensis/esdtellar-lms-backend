import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PgBoss } from 'pg-boss';

import { RemindersService } from '@/modules/reminders/reminders.service';
import { EmailFailureAlertsService } from '@/modules/reminders/email-failure-alerts.service';
import { PasswordResetService } from '@/modules/auth/password-reset.service';
import { WorkerWatchService } from '@/modules/alerts/watchdog.service';
import { RetentionService } from '@/modules/retention/retention.service';
import { KpiSnapshotsService } from '@/modules/kpi-snapshots/kpi-snapshots.service';
import {
  TUTOR_INGEST_QUEUE,
  TUTOR_RECONCILE_QUEUE,
  TutorIngestQueue,
  type TutorIngestJob,
} from '@/modules/ai-tutor/ingest/tutor-ingest.queue';
import { TutorIngestService } from '@/modules/ai-tutor/ingest/tutor-ingest.service';
import { VIDEO_QUEUES, type VideoJob } from '@/modules/ai-tutor/ingest/video/video.types';

import {
  HISTORY_IMPORT_HOUSEKEEPING_QUEUE,
  HISTORY_IMPORT_QUEUE,
  HistoryImportQueue,
  type HistoryImportJob,
} from '@/modules/history-import/history-import.queue';
import { HistoryImportService } from '@/modules/history-import/history-import.service';

import { OutboxDrainJob } from './outbox-drain.job';

/**
 * pg-boss: the scheduler and the single-consumer lock.
 *
 * ## It is NOT the message store, and that is the central design decision
 *
 * The obvious shape is one pg-boss job per email. It is wrong here, for a
 * reason worth stating where somebody will read it:
 *
 *   - Publishing a job AND inserting the outbox row is a dual write. The
 *     transaction can commit on one and not the other, in either direction
 *     — a job for a notification that rolled back, or a notification whose
 *     email was silently never queued. Neither is detectable afterwards.
 *   - You lose the single-table "show me every email we ever sent this
 *     learner" query, which support needs in week one.
 *   - Per-job concurrency is a poor fit for a one-message-per-second global
 *     budget. Pacing a loop is trivially correct; pacing N independent
 *     workers is not.
 *
 * So the outbox table holds the mail and pg-boss holds the clock. What it
 * buys, and it is plenty:
 *
 *   - **Cron.** This codebase has never had a scheduler — seven places in
 *     BACKEND_STRUCTURE.md say so, and three features are missing because
 *     of it (`course_due_soon` could not fire at all).
 *   - **`singletonKey`**, so a second worker cannot drain concurrently even
 *     if pm2 is misconfigured. Belt to `FOR UPDATE SKIP LOCKED`'s braces.
 *   - Retry and backoff for the tick itself, and job history.
 *
 * ## Only the worker provides this
 *
 * It is registered by `WorkerModule` and by nothing else, so the API cannot
 * start a consumer. That is structural rather than a convention somebody
 * has to remember — the provider is simply not in the API's graph.
 */
@Injectable()
export class PgBossService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('PgBoss');
  private boss: PgBoss | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly drain: OutboxDrainJob,
    private readonly reminders: RemindersService,
    private readonly failureAlerts: EmailFailureAlertsService,
    private readonly passwordReset: PasswordResetService,
    private readonly retention: RetentionService,
    private readonly kpiSnapshots: KpiSnapshotsService,
    /** Heartbeat, API health check and incident clocks for the Cliq alerts (§10.50). */
    private readonly watch: WorkerWatchService,
    /** AI tutor ingestion: the first on-demand queue (v2 docs/ai-tutor/02 §1). */
    private readonly tutorIngest: TutorIngestService,
    private readonly tutorQueue: TutorIngestQueue,
    /** Learning history import (0128): commit and undo jobs, and their housekeeping. */
    private readonly historyImport: HistoryImportService,
    private readonly historyQueue: HistoryImportQueue,
  ) {}

  async onModuleInit(): Promise<void> {
    const connectionString = this.config.getOrThrow<string>('database.url');

    this.boss = new PgBoss({
      connectionString,
      ssl: this.config.get<boolean>('database.ssl')
        ? {
            rejectUnauthorized:
              this.config.get<boolean>('database.sslRejectUnauthorized') ?? true,
          }
        : false,
      // Its own schema, so pg-boss's tables never collide with ours and a
      // `\dt` in the app schema stays readable.
      schema: 'pgboss',
      // Small: cron jobs, two tutor-ingest reads and a few video steps at a time.
      max: 6,
    });

    this.boss.on('error', (error: Error) => {
      this.logger.error(`pg-boss: ${error.message}`);
    });

    await this.boss.start();

    await this.registerDrain();
    await this.registerPrune();
    await this.registerDueSoon();
    await this.registerDueToday();
    await this.registerOverdue();
    await this.registerFailureAlerts();
    await this.registerWelcomeReconcile();
    await this.registerRetentionSweep();
    await this.registerKpiSnapshots();
    await this.registerWatch();
    await this.registerTutorIngest();
    await this.registerHistoryImport();

    this.logger.log(
      'Worker started — email drain every minute, due-today at 08:00 and ' +
        'due-soon at 09:00 UTC, prune at 03:00 UTC, retention sweep at 04:00 UTC, KPI snapshots at 18:20 UTC.',
    );
  }

  private async registerDrain(): Promise<void> {
    const boss = this.boss!;
    const queue = 'email-outbox-drain';
    await boss.createQueue(queue);

    await boss.work(queue, async () => {
      await this.drain.run();
    });

    /**
     * `singletonSeconds` just under the interval, so a tick that overruns
     * cannot stack a second one behind it. A drain that is still sending
     * when the next minute arrives should be left alone, not doubled.
     */
    await boss.schedule(queue, '* * * * *', undefined, {
      singletonKey: 'drain',
      singletonSeconds: 55,
    });
  }

  private async registerPrune(): Promise<void> {
    const boss = this.boss!;
    const queue = 'email-outbox-prune';
    await boss.createQueue(queue);
    await boss.work(queue, async () => {
      await this.drain.prune(90);
    });
    // 03:00 UTC — nothing else runs then, and the delete is a long scan.
    await boss.schedule(queue, '0 3 * * *', undefined, {
      singletonKey: 'prune',
    });
  }

  /**
   * `course_due_soon`, the first scheduled job this product has ever had.
   *
   * 09:00 UTC — a reminder that lands overnight is read with the morning's
   * backlog, and the alternative (the learner's own local morning) would
   * need a per-tenant timezone this product does not store.
   */
  private async registerDueSoon(): Promise<void> {
    const boss = this.boss!;
    const queue = 'course-due-soon';
    await boss.createQueue(queue);
    await boss.work(queue, async () => {
      await this.reminders.sendDueSoon();
    });
    await boss.schedule(queue, '0 9 * * *', undefined, {
      singletonKey: 'due-soon',
    });
  }

  /**
   * The due-TODAY, not-started push. At 08:00 UTC, an hour before the due-soon
   * sweep, so a learner who gets both on the last day reads "due today" first.
   */
  /** The once-only OVERDUE notice (2026-12-02), daily at 08:30 UTC. */
  private async registerOverdue(): Promise<void> {
    const boss = this.boss!;
    const queue = 'course-overdue';
    await boss.createQueue(queue);
    await boss.work(queue, async () => {
      await this.reminders.sendOverdue();
    });
    await boss.schedule(queue, '30 8 * * *', undefined, {
      singletonKey: 'course-overdue',
    });
  }

  private async registerDueToday(): Promise<void> {
    const boss = this.boss!;
    const queue = 'course-due-today';
    await boss.createQueue(queue);
    await boss.work(queue, async () => {
      await this.reminders.sendDueToday();
    });
    await boss.schedule(queue, '0 8 * * *', undefined, {
      singletonKey: 'due-today',
    });
  }

  /**
   * Tell each organization's admins about emails that gave up.
   *
   * HOURLY, not per-failure and not daily. Per-failure is impossible from
   * here (the cycle `EmailFailureAlertsService` documents) and daily is too
   * slow for the thing an admin actually wants to catch — a misconfigured
   * credential that is failing everything. An hour is short enough to act
   * on and long enough that a transport blip has usually resolved itself
   * into retries rather than alerts.
   *
   * At :20 past, deliberately off the hour: the drain runs every minute and
   * the prune at 03:00, and stacking a third job on a round number on a
   * 2-vCPU box shared with two other applications buys nothing.
   */
  private async registerFailureAlerts(): Promise<void> {
    const boss = this.boss!;
    const queue = 'email-failure-alerts';
    await boss.createQueue(queue);
    await boss.work(queue, async () => {
      await this.failureAlerts.sweep();
    });
    await boss.schedule(queue, '20 * * * *', undefined, {
      singletonKey: 'failure-alerts',
    });
  }

  /**
   * Re-queue welcome emails for bulk-created learners whose enqueue slipped
   * through (§10.33). Every 10 minutes — a learner who cannot sign in is more
   * urgent than the hourly failure sweep, and the grace window inside
   * reconcileWelcomes keeps it from racing a request that is about to clear
   * the flag itself.
   */
  private async registerWelcomeReconcile(): Promise<void> {
    const boss = this.boss!;
    const queue = 'welcome-reconcile';
    await boss.createQueue(queue);
    await boss.work(queue, async () => {
      await this.passwordReset.reconcileWelcomes();
    });
    await boss.schedule(queue, '*/10 * * * *', undefined, {
      singletonKey: 'welcome-reconcile',
    });
  }

  /**
   * Data-retention sweep (PDPA #7). Daily at 04:00 UTC — a quiet hour after the
   * 03:00 prune, and the sweep is a no-op unless RETENTION_ENABLED is set, so an
   * idle schedule costs nothing. It anonymises long-deactivated users' PII.
   */
  private async registerRetentionSweep(): Promise<void> {
    const boss = this.boss!;
    const queue = 'retention-sweep';
    await boss.createQueue(queue);
    await boss.work(queue, async () => {
      await this.retention.sweep();
    });
    await boss.schedule(queue, '0 4 * * *', undefined, {
      singletonKey: 'retention-sweep',
    });
  }

  /**
   * Dashboard figures per organization, once a day (0127; v2 dashboard
   * trends). 18:20 UTC is 23:50 India: the record is where the India day
   * ended. Also sent once at start, so the first point exists the day it ships
   * rather than the next night; a second run the same day only overwrites.
   */
  private async registerKpiSnapshots(): Promise<void> {
    const boss = this.boss!;
    const queue = 'kpi-snapshots';
    await boss.createQueue(queue);
    await boss.work(queue, async () => {
      try {
        const { recorded, failed } = await this.kpiSnapshots.recordAll();
        this.logger.log(`KPI snapshots: ${recorded} organizations recorded, ${failed} failed.`);
      } catch (error) {
        this.logger.warn(`${queue} failed: ${String(error)}`);
      }
    });
    await boss.schedule(queue, '20 18 * * *', undefined, { singletonKey: queue });
    await boss.send(queue, {}, { singletonKey: `${queue}-boot` });
  }

  /**
   * The Cliq watch (§10.50). Every minute: write the worker heartbeat (the API
   * alerts if it goes stale) and check the API's health endpoint. Hourly at
   * :40: post incidents whose legal clocks are overdue or due within a day.
   * Both catch their own errors, so a failed check never fails the job queue.
   */
  private async registerWatch(): Promise<void> {
    const boss = this.boss!;
    for (const [queue, cron, run] of [
      ['system-watch', '* * * * *', () => this.watch.minute()],
      ['incident-clocks', '40 * * * *', () => this.watch.incidentClocks()],
    ] as const) {
      await boss.createQueue(queue);
      await boss.work(queue, async () => {
        try {
          await run();
        } catch (error) {
          this.logger.warn(`${queue} failed: ${String(error)}`);
        }
      });
      await boss.schedule(queue, cron, undefined, { singletonKey: queue });
    }
  }

  /**
   * AI tutor ingestion (v2 docs/ai-tutor/02 §1, §10).
   *
   * 'tutor-ingest' is the first ON-DEMAND queue here: the API sends one job
   * per asset (`TutorIngestQueue`, singletonKey = asset_ref on a 'stately'
   * queue, so repeated saves coalesce). Two reads at a time, one per
   * organization (`group` = content owner org). A read that throws is retried
   * by pg-boss (2 retries, backoff); a bad FILE is not an exception — it is
   * recorded as 'failed' with a plain reason.
   *
   * 'tutor-ingest-reconcile' at 02:15 UTC catches up whatever a hook missed:
   * stale sources deleted, changed or lost assets re-queued.
   */
  private async registerTutorIngest(): Promise<void> {
    const boss = this.boss!;
    await TutorIngestQueue.ensureQueue(boss);
    this.tutorQueue.attachBoss(boss);
    await boss.work<TutorIngestJob>(
      TUTOR_INGEST_QUEUE,
      { localConcurrency: 2, localGroupConcurrency: 1, batchSize: 1 },
      async (jobs) => {
        for (const job of jobs) await this.tutorIngest.process(job.data);
      },
    );

    // Caption-free video reads (docs-notes/INGEST-NOTES.md "Videos without
    // captions"): one ffmpeg pass at a time on this shared host; two model
    // calls at a time per kind (low OpenRouter credit answers 402 to bursts).
    const video: Array<[string, number]> = [
      [VIDEO_QUEUES.prepare, 1],
      [VIDEO_QUEUES.transcribe, 2],
      [VIDEO_QUEUES.frames, 2],
      [VIDEO_QUEUES.assemble, 1],
    ];
    for (const [queue, localConcurrency] of video) {
      await boss.work<VideoJob>(queue, { localConcurrency, localGroupConcurrency: localConcurrency, batchSize: 1 }, async (jobs) => {
        for (const job of jobs) await this.tutorIngest.runVideoJob(queue, job.data);
      });
    }

    await boss.createQueue(TUTOR_RECONCILE_QUEUE);
    await boss.work(TUTOR_RECONCILE_QUEUE, async () => {
      try {
        await this.tutorIngest.reconcile();
      } catch (error) {
        this.logger.warn(`${TUTOR_RECONCILE_QUEUE} failed: ${String(error)}`);
      }
    });
    await boss.schedule(TUTOR_RECONCILE_QUEUE, '15 2 * * *', undefined, {
      singletonKey: TUTOR_RECONCILE_QUEUE,
    });
  }

  /**
   * Learning history import (0128). 'history-import' is on demand: the API
   * sends one job per commit or undo (singletonKey action:batch on a 'stately'
   * queue). One at a time: a 50,000-row import is a few minutes of single-row
   * transactions and must not crowd the email drain. A crash mid-run is safe:
   * pg-boss retries an expired job, and the housekeeping every 10 minutes
   * resends any batch whose heartbeat stopped; a run resumes at the first row
   * not yet written. Housekeeping also expires previews and staged rows after
   * 7 days (contract D8), independently of the retention switch.
   */
  private async registerHistoryImport(): Promise<void> {
    const boss = this.boss!;
    await HistoryImportQueue.ensureQueue(boss);
    this.historyQueue.attachBoss(boss);
    await boss.work<HistoryImportJob>(
      HISTORY_IMPORT_QUEUE,
      { localConcurrency: 1, batchSize: 1 },
      async (jobs) => {
        for (const job of jobs) await this.historyImport.process(job.data);
      },
    );
    await boss.createQueue(HISTORY_IMPORT_HOUSEKEEPING_QUEUE);
    await boss.work(HISTORY_IMPORT_HOUSEKEEPING_QUEUE, async () => {
      try {
        await this.historyImport.housekeeping();
      } catch (error) {
        this.logger.warn(`${HISTORY_IMPORT_HOUSEKEEPING_QUEUE} failed: ${String(error)}`);
      }
    });
    await boss.schedule(HISTORY_IMPORT_HOUSEKEEPING_QUEUE, '*/10 * * * *', undefined, {
      singletonKey: HISTORY_IMPORT_HOUSEKEEPING_QUEUE,
    });
  }

  /**
   * Graceful stop.
   *
   * `beginShutdown()` first, so the drain loop finishes the message it is
   * sending and then stops claiming new ones — the rest of the batch stays
   * claimed and the reaper returns it within ten minutes. Racing a SIGKILL
   * to finish 25 sends would be the worse trade.
   */
  async onApplicationShutdown(): Promise<void> {
    this.drain.beginShutdown();
    if (!this.boss) return;
    try {
      await this.boss.stop({ graceful: true, close: true });
      this.logger.log('pg-boss stopped.');
    } catch (error) {
      this.logger.warn(
        `pg-boss did not stop cleanly: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
