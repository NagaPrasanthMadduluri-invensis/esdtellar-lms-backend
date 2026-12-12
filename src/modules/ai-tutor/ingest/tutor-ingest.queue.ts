import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PgBoss } from 'pg-boss';

import type { AppConfig } from '@/config/configuration';

import { planLesson, planResource, type PlannedAsset } from './asset-plan';
import { ChunkWriter } from './chunk-writer';
import { nativeRequire } from './native-require';
import { TutorIngestRepository, type StoredSource } from './tutor-ingest.repository';
import { VIDEO_QUEUES, type VideoJob, type VideoQueueName } from './video/video.types';

/** The on-demand job queue (the first `boss.send` in this codebase). */
export const TUTOR_INGEST_QUEUE = 'tutor-ingest';
/** The nightly catch-up. */
export const TUTOR_RECONCILE_QUEUE = 'tutor-ingest-reconcile';

export interface TutorIngestJob {
  assetRef: string;
  reason: string;
}

/** A job queued or running longer than this is presumed lost and sent again. */
const STALE_MS = 60 * 60 * 1000;
/** Lessons planned per round trip when a whole course or org is (re-)read. */
const PAGE = 200;

export interface SyncOptions {
  reason: string;
  /** Re-read even when the stored version matches (admin "re-read"). */
  force?: boolean;
}

/**
 * The AI tutor's enqueue API (v2 docs/ai-tutor/02 §1). Called from the content
 * hooks (lesson save, captions, resources, org switch) and by the nightly
 * reconcile. Every public method NEVER throws: indexing is a best-effort side
 * effect (BACKEND_STRUCTURE §8.4) and must not fail an admin's save.
 *
 * What each call does, in the request:
 *  1. re-plans the lesson's assets from the live rows (asset-plan.ts);
 *  2. DELETES, synchronously, every stored source the plan no longer has —
 *     a lesson deactivated, unstaged, turned into a quiz, a caption or file
 *     removed — so nothing stale is ever searchable;
 *  3. if the tutor gate is open (AI on, and the org switched the tutor on or
 *     the course is platform content), writes the status of assets that need
 *     no reading ('unsupported', answer-key files) directly, and sends one
 *     pg-boss job per asset whose version changed (singletonKey = asset_ref,
 *     so repeated saves coalesce into one queued job).
 *
 * The API process sends through its own small pg-boss client, started on
 * first use. If pg-boss cannot be reached the source stays 'queued' with its
 * old version and the nightly reconcile sends it again. The worker attaches
 * its own instance instead (`attachBoss`).
 */
@Injectable()
export class TutorIngestQueue implements OnApplicationShutdown {
  private readonly logger = new Logger('TutorIngestQueue');
  private attached: PgBoss | null = null;
  private sender: Promise<PgBoss | null> | null = null;
  private senderRetryAt = 0;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly config: ConfigService,
    private readonly repository: TutorIngestRepository,
    private readonly writer: ChunkWriter,
  ) {}

  /* ── pg-boss ── */

  /** The queue's options, in one place for the API's sender and the worker. */
  static async ensureQueue(boss: PgBoss): Promise<void> {
    await boss.createQueue(TUTOR_INGEST_QUEUE, {
      // One queued + one active per asset: a save during a read queues exactly one re-read.
      policy: 'stately',
      retryLimit: 2,
      retryDelay: 60,
      retryBackoff: true,
      // A 300-page PDF plus embeddings: generous, but a hung read must end.
      expireInSeconds: 15 * 60,
      deleteAfterSeconds: 7 * 24 * 3600,
    });
    // Reading a video without captions (docs-notes/INGEST-NOTES.md "Videos
    // without captions"). All 'stately' with singletonKey = the video's cache
    // key (+ part/batch), so a re-send while one is queued is a no-op.
    const week = 7 * 24 * 3600;
    // The one ffmpeg pass over the file: a 3-hour video decodes in ~12 min.
    await boss.createQueue(VIDEO_QUEUES.prepare, { policy: 'stately', retryLimit: 2, retryDelay: 60, retryBackoff: true, expireInSeconds: 45 * 60, deleteAfterSeconds: week });
    // One 10-minute audio part / one batch of 8 frames: a 120 s HTTP timeout per call.
    await boss.createQueue(VIDEO_QUEUES.transcribe, { policy: 'stately', retryLimit: 3, retryDelay: 60, retryBackoff: true, expireInSeconds: 5 * 60, deleteAfterSeconds: week });
    await boss.createQueue(VIDEO_QUEUES.frames, { policy: 'stately', retryLimit: 3, retryDelay: 60, retryBackoff: true, expireInSeconds: 5 * 60, deleteAfterSeconds: week });
    await boss.createQueue(VIDEO_QUEUES.assemble, { policy: 'stately', retryLimit: 2, retryDelay: 60, retryBackoff: true, expireInSeconds: 15 * 60, deleteAfterSeconds: week });
  }

  /** The worker hands over its running instance; no second client is started. */
  attachBoss(boss: PgBoss): void {
    this.attached = boss;
  }

  private aiEnabled(): boolean {
    const ai = this.config.get<AppConfig['ai']>('ai');
    return !!ai && ai.enabled && ai.apiKey.length > 0;
  }

  private async boss(): Promise<PgBoss | null> {
    if (this.attached) return this.attached;
    if (!this.sender) {
      if (Date.now() < this.senderRetryAt) return null;
      this.sender = this.startSender().catch((error: unknown) => {
        this.logger.warn(`Tutor queue unavailable (the nightly reconcile will catch up): ${String(error)}`);
        this.sender = null;
        this.senderRetryAt = Date.now() + 60_000;
        return null;
      });
    }
    return this.sender;
  }

  private async startSender(): Promise<PgBoss> {
    // Loaded on first use, with Node's loader: pg-boss is an ES module (see native-require.ts).
    const { PgBoss: PgBossClass } = nativeRequire<typeof import('pg-boss')>('pg-boss');
    const boss = new PgBossClass({
      connectionString: this.config.getOrThrow<string>('database.url'),
      ssl: this.config.get<boolean>('database.ssl')
        ? { rejectUnauthorized: this.config.get<boolean>('database.sslRejectUnauthorized') ?? true }
        : false,
      schema: 'pgboss',
      max: 1,
      // A sender only: no maintenance, no cron. Those run in the worker.
      supervise: false,
      schedule: false,
    });
    boss.on('error', (error: Error) => this.logger.warn(`pg-boss: ${error.message}`));
    await boss.start();
    await TutorIngestQueue.ensureQueue(boss);
    return boss;
  }

  private send(asset: PlannedAsset, reason: string): void {
    const p = (async () => {
      const boss = await this.boss();
      if (!boss) return;
      const job: TutorIngestJob = { assetRef: asset.assetRef, reason };
      await boss.send(TUTOR_INGEST_QUEUE, job, {
        singletonKey: asset.assetRef,
        // One read per organization at a time (02 §10), enforced by the worker.
        group: { id: String(asset.organizationId) },
      });
    })()
      .catch((error: unknown) => this.logger.warn(`Could not queue ${asset.assetRef}: ${String(error)}`))
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  /**
   * Send one step of a video read. Never throws: a lost send is caught up by
   * the nightly reconcile, which re-sends whatever a video's plan still lacks.
   */
  sendVideoJob(name: VideoQueueName, job: VideoJob, organizationId: number): Promise<void> {
    const p: Promise<void> = (async () => {
      const boss = await this.boss();
      if (!boss) return;
      await boss.send(name, job, {
        singletonKey: job.index === undefined ? job.key : `${job.key}#${job.index}`,
        group: { id: String(organizationId) },
      });
    })()
      .catch((error: unknown) => this.logger.warn(`Could not queue ${name}: ${String(error)}`))
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
    return p;
  }

  /** Wait for sends started by this process (tests, shutdown). */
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

  /* ── Public API (never throws) ── */

  async enqueueLesson(lessonId: number, reason: string): Promise<void> {
    await this.safely(`lesson ${lessonId}`, () => this.syncLessons([lessonId], { reason }));
  }

  /** A lesson's supporting file was added or changed. */
  async enqueueResource(resourceId: number, reason: string): Promise<void> {
    await this.safely(`resource ${resourceId}`, async () => {
      const lessonId = await this.repository.lessonIdOfResource(resourceId);
      if (lessonId !== null) await this.syncLessons([lessonId], { reason });
    });
  }

  async enqueueCourseResource(resourceId: number, reason: string): Promise<void> {
    await this.safely(`course resource ${resourceId}`, () => this.syncCourseResources([resourceId], { reason }));
  }

  /** Every lesson and course file of one course (e.g. after a duplicate). */
  async enqueueCourse(courseId: number, reason: string): Promise<void> {
    await this.safely(`course ${courseId}`, async () => {
      const ids = await this.repository.lessonIdsOfCourse(courseId);
      for (let i = 0; i < ids.length; i += PAGE) await this.syncLessons(ids.slice(i, i + PAGE), { reason });
      await this.syncCourseResources(await this.repository.courseResourceIds([courseId]), { reason });
    });
  }

  /** The org just switched the tutor on: read every course it owns. */
  async enqueueOrganization(organizationId: number, reason: string): Promise<void> {
    await this.safely(`organization ${organizationId}`, async () => {
      for (const courseId of await this.repository.courseIdsOwnedBy(organizationId)) {
        const ids = await this.repository.lessonIdsOfCourse(courseId);
        for (let i = 0; i < ids.length; i += PAGE) await this.syncLessons(ids.slice(i, i + PAGE), { reason });
        await this.syncCourseResources(await this.repository.courseResourceIds([courseId]), { reason });
      }
    });
  }

  /** Lesson deleted or deactivated: its chunks go now, in the request. */
  async removeLesson(lessonId: number): Promise<void> {
    await this.safely(`remove lesson ${lessonId}`, () => this.repository.deleteSourcesOfLesson(lessonId));
  }

  /** A lesson's supporting file was deleted. */
  async removeResource(resourceId: number): Promise<void> {
    await this.safely(`remove resource ${resourceId}`, () => this.repository.deleteSourcesByRefs([`resource:${resourceId}`]));
  }

  async removeCourseResource(resourceId: number): Promise<void> {
    await this.safely(`remove course resource ${resourceId}`, () =>
      this.repository.deleteSourcesByRefs([`course_resource:${resourceId}`]),
    );
  }

  /** A module was deleted (its lessons are now staged): drop what learners can no longer open. */
  async removeIneligibleInCourse(courseId: number): Promise<void> {
    await this.safely(`course ${courseId} cleanup`, () => this.repository.deleteIneligibleLessonSources(courseId));
  }

  /** Run, log any failure, and track it so shutdown waits for it. */
  private safely(what: string, run: () => Promise<unknown>): Promise<void> {
    const p: Promise<void> = run()
      .then(() => undefined)
      .catch((error: unknown) => {
        this.logger.warn(`Tutor indexing step failed for ${what}: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
    return p;
  }

  /* ── Planning (also used by the reconcile) ── */

  private needsRead(asset: PlannedAsset, stored: StoredSource | undefined, force: boolean): boolean {
    if (force || !stored) return true;
    if (stored.sourceVersion !== asset.sourceVersion) return true;
    if (stored.status === 'failed') return true;
    if (stored.status === 'queued' || stored.status === 'running') {
      return Date.now() - Date.parse(stored.updatedAt) > STALE_MS;
    }
    return false;
  }

  /** Assets that need no reading: their status is written here and now. */
  private async writeStatusOnly(asset: PlannedAsset): Promise<void> {
    const read = asset.read;
    if (read.kind !== 'unsupported' && read.kind !== 'quarantined') return;
    await this.writer.write(asset, {
      status: read.kind === 'unsupported' ? 'unsupported' : 'empty',
      statusReason: read.reason,
      contentHash: null,
      chunks: [],
      quarantinedBlocks: read.kind === 'quarantined' ? 1 : 0,
      embeddings: null,
      embeddingModel: null,
    });
  }

  private async dispatch(asset: PlannedAsset, stored: StoredSource | undefined, opts: SyncOptions): Promise<boolean> {
    if (!this.needsRead(asset, stored, !!opts.force)) return false;
    if (asset.read.kind === 'unsupported' || asset.read.kind === 'quarantined') {
      await this.writeStatusOnly(asset);
      return false;
    }
    await this.repository.markQueued(asset);
    this.send(asset, opts.reason);
    return true;
  }

  /** Queue one planned asset regardless of its stored version. */
  async requeueAsset(asset: PlannedAsset, reason: string): Promise<void> {
    await this.repository.markQueued(asset);
    this.send(asset, reason);
  }

  /** Re-plan lessons; delete what is gone; queue what changed. Returns jobs sent. */
  async syncLessons(lessonIds: number[], opts: SyncOptions): Promise<number> {
    if (!lessonIds.length) return 0;
    const [rows, resources, stored] = await Promise.all([
      this.repository.lessonPlanRows(lessonIds),
      this.repository.lessonResources(lessonIds),
      this.repository.storedSourcesOfLessons(lessonIds),
    ]);
    const byLesson = new Map(rows.map((r) => [r.id, r]));
    const storedByRef = new Map(stored.map((s) => [s.assetRef, s]));
    const ai = this.aiEnabled();
    let sent = 0;

    const keep = new Set<string>();
    const planned: { asset: PlannedAsset; gate: boolean }[] = [];
    for (const id of lessonIds) {
      const row = byLesson.get(id);
      if (!row) continue;
      for (const asset of planLesson(row, resources)) {
        keep.add(asset.assetRef);
        planned.push({ asset, gate: row.gateOpen });
      }
    }
    await this.repository.deleteSourcesByRefs(stored.filter((s) => !keep.has(s.assetRef)).map((s) => s.assetRef));

    if (!ai) return 0;
    for (const { asset, gate } of planned) {
      if (!gate) continue;
      if (await this.dispatch(asset, storedByRef.get(asset.assetRef), opts)) sent++;
    }
    return sent;
  }

  async syncCourseResources(resourceIds: number[], opts: SyncOptions): Promise<number> {
    if (!resourceIds.length) return 0;
    let sent = 0;
    const refs = resourceIds.map((id) => `course_resource:${id}`);
    const stored = new Map((await this.repository.storedSourcesByRefs(refs)).map((s) => [s.assetRef, s]));
    for (const id of resourceIds) {
      const row = await this.repository.courseResource(id);
      if (!row) {
        await this.repository.deleteSourcesByRefs([`course_resource:${id}`]);
        continue;
      }
      if (!this.aiEnabled() || !row.gateOpen) continue;
      const asset = planResource(row);
      if (await this.dispatch(asset, stored.get(asset.assetRef), opts)) sent++;
    }
    return sent;
  }
}
