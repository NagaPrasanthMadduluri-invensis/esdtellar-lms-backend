import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AppConfig } from '@/config/configuration';
import { citationLabel } from '@/common/tutor-content';
import { ImageStorageService } from '@/modules/media/storage/image-storage.service';
import { R2StorageService } from '@/modules/media/storage/r2-storage.service';

import { parseAssetRef, planLesson, planResource, type PlannedAsset } from './asset-plan';
import { chunkBlocks } from './chunker';
import { ChunkWriter, type SourceResult } from './chunk-writer';
import { EmbeddingService } from './embedding.service';
import { extractArticle } from './extractors/article.extractor';
import { extractCaptions } from './extractors/captions.extractor';
import { extractPdf, PdfUnavailableError } from './extractors/pdf.extractor';
import { extractPlainText } from './extractors/plain-text.extractor';
import type { Chunk, Extraction } from './ingest.types';
import type { PackageSource } from './scorm/package-files';
import { extractScorm, SCORM_READER_VERSION, type PackageVideoOutcome, type PackageVideoReader } from './scorm/scorm.extractor';
import { TutorIngestQueue, type TutorIngestJob } from './tutor-ingest.queue';
import { TutorIngestRepository } from './tutor-ingest.repository';
import { TutorVideoService, VIDEO_STATUS } from './video/tutor-video.service';
import type { VideoJob } from './video/video.types';
import { isAnswerKeyPicture, isBlankNote, pictureText } from './vision/picture-notes';
import { TutorVisionService } from './vision/tutor-vision.service';
import { factsOf, UNREAD_WORDS, VISION_STATUS, type PictureNote, type ReadFacts, type UnreadWhy } from './vision/vision.types';

/** Where the embedding header's names come from. */
interface Names {
  course: string;
  module: string | null;
  lesson: string | null;
}

type ReadOutcome =
  | { ok: true; extraction: Extraction; contentHash: string }
  /**
   * The read goes on in other jobs; the source waits, 'running'. A video's own
   * jobs finish it; with `again`, this job ran out of its time budget for
   * pictures / narration and the next ingest job carries on (from the cache).
   */
  | { ok: 'pending'; contentHash: string; reason: string; again?: boolean }
  | { ok: false; status: 'failed' | 'skipped_too_large' | 'unsupported'; reason: string; contentHash?: string | null; facts?: ReadFacts };

type BytesResult = { bytes: Buffer } | { tooLarge: number } | { missing: true };

function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export const READ_REASONS = {
  storageOff: "File storage isn't set up on this server, so the tutor can't open files.",
  missing: 'The file is missing from storage. Upload it again.',
  pdfLibrary: "PDF reading isn't set up on this server yet.",
  pdfBroken: "The tutor couldn't open this PDF. It may be password-protected or damaged.",
  scanned: "This file looks like scanned pages or pictures; the tutor can't read those yet.",
  scannedUnread: (why: string) => `This file looks like scanned pages or pictures, and the tutor didn't read them: ${why}.`,
  allQuarantined: 'Everything here looks like an answer key, solutions, rubric or instructor notes, so it was left out.',
  noText: 'There is no text in it to read.',
  semanticLater: 'Search by meaning is not ready for this yet (keyword search works); it is retried tonight.',
  packageMissing: "The package's files are missing from storage. Upload the package again.",
  packageBroken: "The tutor couldn't read this package. It may be damaged; try uploading it again.",
} as const;

/** ai_asset_cache extractor name for package reads (versioned with the readers). */
export const SCORM_CACHE_EXTRACTOR = `scorm-reader@${SCORM_READER_VERSION}`;
/** The cache name of a package read with pictures and narration (vision on) or without. */
export const scormCacheExtractor = (vision: boolean) => (vision ? `${SCORM_CACHE_EXTRACTOR}+vision` : SCORM_CACHE_EXTRACTOR);

/** The video reader's plain reason → why a package's video was not read. */
function videoWhy(reason: string): UnreadWhy {
  if (reason === VIDEO_STATUS.switchedOff) return 'video_off';
  if (reason.startsWith(VIDEO_STATUS.budgetPrefix)) return 'budget';
  if (reason === VIDEO_STATUS.missing) return 'missing';
  if (reason === VIDEO_STATUS.notSetUp || reason === VIDEO_STATUS.storageOff) return 'not_set_up';
  if (reason === VIDEO_STATUS.cantOpen || reason === VIDEO_STATUS.nothingInside) return 'format';
  return 'failed';
}

/** A storage failure while reading a package: thrown on, so pg-boss retries the job. */
class PackageStorageError extends Error {}

/** What a cached package read holds. */
interface CachedScormRead {
  extraction: Extraction;
  contentHash: string;
}

/**
 * The AI tutor's ingestion worker (v2 docs/ai-tutor/02 §1): one job = one
 * asset. Runs in the WORKER process (registered by `PgBossService`); the e2e
 * suite calls `process` directly.
 *
 * Every job re-reads the live rows and re-plans, so a job that arrives late
 * for a lesson since deleted, deactivated or changed does the right thing:
 * deletes, or reads what is there now.
 */
@Injectable()
export class TutorIngestService {
  private readonly logger = new Logger('TutorIngest');

  constructor(
    private readonly config: ConfigService,
    private readonly repository: TutorIngestRepository,
    private readonly writer: ChunkWriter,
    private readonly embeddings: EmbeddingService,
    private readonly queue: TutorIngestQueue,
    private readonly storage: R2StorageService,
    private readonly video: TutorVideoService,
    private readonly vision: TutorVisionService,
    private readonly images: ImageStorageService,
  ) {}

  private get ai(): AppConfig['ai'] {
    return this.config.getOrThrow<AppConfig['ai']>('ai');
  }

  /** Resolve an asset_ref to its live plan, or null when it no longer exists. */
  async resolve(ref: string): Promise<{ asset: PlannedAsset; names: Names; gateOpen: boolean } | null> {
    const owner = parseAssetRef(ref);
    if (!owner) return null;
    if (owner.owner === 'course_resource') {
      const row = await this.repository.courseResource(owner.resourceId);
      if (!row) return null;
      return { asset: planResource(row), names: { course: row.courseName, module: null, lesson: null }, gateOpen: row.gateOpen };
    }
    const lessonId = owner.owner === 'lesson' ? owner.lessonId : await this.repository.lessonIdOfResource(owner.resourceId);
    if (lessonId === null) return null;
    const [row] = await this.repository.lessonPlanRows([lessonId]);
    if (!row) return null;
    const resources = await this.repository.lessonResources([lessonId]);
    const asset = planLesson(row, resources).find((a) => a.assetRef === ref);
    if (!asset) return null;
    return { asset, names: { course: row.courseName, module: row.moduleTitle, lesson: row.title }, gateOpen: row.gateOpen };
  }

  /**
   * Read one asset and replace its chunks. Throws only on infrastructure
   * failure (database), so pg-boss retries; a bad file is recorded as
   * 'failed' with a plain reason instead.
   */
  async process(job: TutorIngestJob): Promise<SourceResult['status'] | 'running' | 'removed' | 'skipped'> {
    const resolved = await this.resolve(job.assetRef);
    if (!resolved) {
      await this.repository.deleteSourcesByRefs([job.assetRef]);
      return 'removed';
    }
    const { asset, names, gateOpen } = resolved;
    if (!gateOpen || !this.ai.enabled) return 'skipped';
    await this.repository.markRunning(asset.assetRef);

    const outcome = await this.read(asset);
    if (outcome.ok === 'pending') {
      // Out of time for pictures / narration: the next job carries on from the cache.
      if (outcome.again) await this.queue.requeueAsset(asset, 'continue reading pictures and narration');
      await this.repository.markWaiting(asset.assetRef, outcome.contentHash, outcome.reason);
      return 'running';
    }
    let result: SourceResult;
    if (!outcome.ok) {
      result = {
        status: outcome.status,
        statusReason: outcome.reason,
        contentHash: outcome.contentHash ?? null,
        chunks: [],
        quarantinedBlocks: 0,
        embeddings: null,
        embeddingModel: null,
        readFacts: outcome.facts ?? null,
      };
    } else {
      result = await this.build(asset, names, outcome.extraction, outcome.contentHash);
    }
    await this.writer.write(asset, result);
    return result.status;
  }

  private async build(asset: PlannedAsset, names: Names, extraction: Extraction, contentHash: string): Promise<SourceResult> {
    const reasons = [...extraction.partialReasons];
    let chunks: Chunk[] = chunkBlocks(extraction.blocks);
    const max = this.ai.tutorMaxChunksPerAsset;
    if (chunks.length > max) {
      reasons.push(`Only the first ${max} of ${chunks.length} passages are read.`);
      chunks = chunks.slice(0, max);
    }
    const q = extraction.quarantinedBlocks;
    const leftOut = extraction.leftOutReason !== undefined ? extraction.leftOutReason : q > 0
      ? `Left out ${q} ${asset.contentType === 'pdf' ? (q === 1 ? 'page' : 'pages') : q === 1 ? 'section' : 'sections'} that look like an answer key, solutions, rubric or instructor notes.`
      : null;

    const facts = extraction.facts ?? null;
    if (extraction.unsupportedReason || !chunks.length) {
      const unsupported = !!extraction.unsupportedReason || (extraction.needsVision ?? 0) > 0;
      const scanned = facts?.unreadWhy ? READ_REASONS.scannedUnread(UNREAD_WORDS[facts.unreadWhy]) : READ_REASONS.scanned;
      const reason = extraction.unsupportedReason
        ?? ((extraction.needsVision ?? 0) > 0 ? scanned
          : q > 0 ? extraction.emptyReason ?? READ_REASONS.allQuarantined : extraction.noTextReason ?? READ_REASONS.noText);
      return {
        status: unsupported ? 'unsupported' : 'empty',
        statusReason: [reason, ...(extraction.leftOutReason ? [extraction.leftOutReason] : [])].join(' '),
        contentHash, chunks: [], quarantinedBlocks: q, embeddings: null, embeddingModel: null, readFacts: facts,
      };
    }

    let embeddings: number[][] | null = null;
    let embeddingModel: string | null = null;
    if (this.embeddings.isEnabled() && (await this.writer.hasEmbeddingColumn())) {
      const header = (c: Chunk) =>
        [names.course, names.module, names.lesson, citationLabel(asset.contentType, c.locator)].filter(Boolean).join(' › ');
      embeddings = await this.embeddings.embed(
        chunks.map((c) => `${header(c)}\n\n${c.text}`),
        { organizationId: asset.organizationId, userId: null, feature: 'tutor_ingest' },
      );
      if (embeddings) embeddingModel = this.embeddings.model;
      else reasons.push(READ_REASONS.semanticLater);
    }

    const partial = extraction.partialReasons.length > 0 || reasons.some((r) => r.startsWith('Only the first'));
    const statusReason = [
      ...(extraction.summary ? [extraction.summary] : []), ...reasons, ...(extraction.notes ?? []), ...(leftOut ? [leftOut] : []),
    ].join(' ') || null;
    return {
      status: partial ? 'partial' : 'ready',
      statusReason,
      contentHash,
      chunks,
      quarantinedBlocks: q,
      embeddings,
      embeddingModel,
      readFacts: facts,
    };
  }

  private async read(asset: PlannedAsset): Promise<ReadOutcome> {
    const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
    const startedAt = Date.now();
    const read = asset.read;
    switch (read.kind) {
      case 'article': {
        const html = asset.lessonId === null ? null : await this.repository.lessonBody(asset.lessonId);
        return this.readArticle(asset, html, sha(html ?? ''), startedAt);
      }
      case 'image':
        return this.readImage(asset, read);
      case 'captions':
      case 'pdf':
      case 'text': {
        const cap = read.kind === 'captions'
          ? this.config.get<number>('media.captionMaxBytes') ?? 2 * 1024 * 1024
          : this.config.get<number>('media.documentMaxBytes') ?? 100 * 1024 * 1024;
        if (!this.storage.isConfigured) return { ok: false, status: 'failed', reason: READ_REASONS.storageOff };
        const got = await this.bytes(read.key, cap);
        if ('missing' in got) return { ok: false, status: 'failed', reason: READ_REASONS.missing };
        if ('tooLarge' in got) {
          return { ok: false, status: 'skipped_too_large', reason: `This file is larger than the ${formatMb(cap)} the tutor reads.` };
        }
        const contentHash = sha(got.bytes);
        if (read.kind === 'captions') return { ok: true, extraction: extractCaptions(got.bytes.toString('utf8')), contentHash };
        if (read.kind === 'text') return { ok: true, extraction: extractPlainText(got.bytes.toString('utf8'), { csv: read.csv }), contentHash };
        try {
          const reader = this.vision.reader(asset.organizationId, {
            startedAt,
            progress: (done, total) => this.repository.markProgress(asset.assetRef, VISION_STATUS.progress(done, total, 'scanned pages and charts')),
          });
          const pdf = await extractPdf(got.bytes, {
            maxPages: this.ai.tutorMaxPdfPages,
            vision: { maxPages: this.ai.tutorVision.maxItemsPerAsset, reader },
          });
          if (pdf.facts?.pending) return { ok: 'pending', again: true, contentHash, reason: VISION_STATUS.progress(pdf.facts.vision, pdf.facts.vision + pdf.facts.unread, 'scanned pages and charts') };
          return { ok: true, extraction: pdf, contentHash };
        } catch (error) {
          if (error instanceof PdfUnavailableError) {
            this.logger.error('pdfjs-dist could not be loaded; PDFs are not indexed.');
            return { ok: false, status: 'failed', reason: READ_REASONS.pdfLibrary, contentHash };
          }
          this.logger.warn(`PDF ${asset.assetRef} unreadable: ${error instanceof Error ? error.message : String(error)}`);
          return { ok: false, status: 'failed', reason: READ_REASONS.pdfBroken, contentHash };
        }
      }
      case 'scorm': {
        if (!this.storage.isConfigured) return { ok: false, status: 'failed', reason: READ_REASONS.storageOff };
        const key = `scorm:${read.storagePrefix}`;
        // Reads with pictures / narration and reads without are cached apart, so switching vision on reads again.
        const extractor = scormCacheExtractor(this.vision.enabled);
        const cached = (await this.repository.cachedOutput(key, extractor)) as CachedScormRead | null;
        if (cached?.extraction && Array.isArray(cached.extraction.blocks)) {
          return { ok: true, extraction: cached.extraction, contentHash: cached.contentHash };
        }
        const source = this.packageSource(read.storagePrefix);
        if (!(await source.list()).length) return { ok: false, status: 'failed', reason: READ_REASONS.packageMissing };
        let result: Awaited<ReturnType<typeof extractScorm>>;
        const reader = this.vision.reader(asset.organizationId, {
          startedAt,
          progress: (done, total) => this.repository.markProgress(asset.assetRef, VISION_STATUS.progress(done, total, "the package's pictures")),
        });
        try {
          result = await extractScorm(source, { packageId: read.packageId, title: read.title, entryPoint: read.entryPoint }, undefined, {
            reader,
            limits: { maxImageBytes: this.ai.tutorVision.maxImageBytes, maxAudioBytes: this.ai.tutorVision.maxNarrationBytes },
            videos: this.packageVideoReader(asset.organizationId, read.storagePrefix),
          });
        } catch (error) {
          if (error instanceof PackageStorageError) throw error.cause ?? error;
          // A package shape no reader expected: recorded, not retried forever.
          this.logger.warn(`SCORM ${asset.assetRef} unreadable: ${error instanceof Error ? error.message : String(error)}`);
          return { ok: false, status: 'failed', reason: READ_REASONS.packageBroken };
        }
        const { tool, unitsRead, unitsTotal, contentHash, videoPending, videosToRetry, ...extraction } = result;
        if (videoPending) {
          // The video jobs re-read this source when the video's read is done (found by the video's content hash).
          return { ok: 'pending', contentHash: videoPending.contentHash, reason: videoPending.reason };
        }
        this.logger.log(`SCORM ${asset.assetRef}: ${tool ?? 'unknown'} package, ${unitsRead}/${unitsTotal} units with text.`);
        const facts = extraction.facts;
        if (facts?.pending) {
          return { ok: 'pending', again: true, contentHash, reason: VISION_STATUS.progress(facts.vision + facts.speech, facts.vision + facts.speech + facts.unread, "the package's pictures and narration") };
        }
        // A read still waiting on the allowance, a failed model call or the video switch is not kept: it is read again.
        if ((!facts || facts.retry === null || facts.retry === 'off') && !videosToRetry) {
          await this.repository.storeOutput(key, extractor, { extraction, contentHash } satisfies CachedScormRead);
        }
        return { ok: true, extraction, contentHash };
      }
      case 'media':
        return this.video.read(asset, read);
      default:
        // unsupported / quarantined are written by the queue without a job.
        return { ok: false, status: 'failed', reason: READ_REASONS.noText };
    }
  }

  /**
   * An article, with its stored pictures read by the vision model (when on):
   * each picture's text and description join the section it sits in.
   */
  private async readArticle(asset: PlannedAsset, html: string | null, contentHash: string, startedAt: number): Promise<ReadOutcome> {
    const first = extractArticle(html);
    if (!first.pictures.length) return { ok: true, extraction: first, contentHash };
    const reader = this.vision.reader(asset.organizationId, {
      startedAt,
      progress: (done, total) => this.repository.markProgress(asset.assetRef, VISION_STATUS.progress(done, total, "the lesson's pictures")),
    });
    const files: Array<{ id: string; bytes: Buffer }> = [];
    const unread: UnreadWhy[] = [];
    for (const src of first.pictures) {
      if (!reader.picturesOn) {
        unread.push('off');
        continue;
      }
      const bytes = await this.localPicture(src);
      if (bytes) files.push({ id: src, bytes });
      else unread.push('missing');
    }
    const outcomes = files.length ? await reader.pictures(files) : new Map();
    const notes = new Map<string, PictureNote>();
    for (const [src, o] of outcomes) {
      if (o.ok) notes.set(src, o.note);
      else unread.push(o.why);
    }
    const facts = factsOf(notes.size, 0, unread);
    if (facts.pending) {
      return { ok: 'pending', again: true, contentHash, reason: VISION_STATUS.progress(notes.size, first.pictures.length, "the lesson's pictures") };
    }
    const extraction = notes.size ? extractArticle(html, { pictures: notes }) : first;
    const said: string[] = [];
    if (notes.size) said.push(`${notes.size} ${notes.size === 1 ? 'picture was' : 'pictures were'} read by the AI picture reader.`);
    if (unread.length) {
      said.push(`${unread.length} ${unread.length === 1 ? "picture wasn't" : "pictures weren't"} read: ${UNREAD_WORDS[facts.unreadWhy!]}.`);
    }
    return { ok: true, extraction: { ...extraction, notes: said, facts }, contentHash };
  }

  /** A stored lesson picture (`/uploads/course-thumbnails/…`) from the uploads folder, within the byte cap; null when missing or too large. */
  private async localPicture(src: string): Promise<Buffer | null> {
    const name = src.split('/').pop() ?? '';
    if (!/^[0-9a-f-]{36}\.(?:jpg|png|webp|gif)$/.test(name)) return null;
    try {
      const bytes = await readFile(join(this.images.rootPath, 'course-thumbnails', name));
      return bytes.length <= this.ai.tutorVision.maxImageBytes ? bytes : null;
    } catch {
      return null;
    }
  }

  /** An image lesson or file: its text and a short description, by the vision model. */
  private async readImage(asset: PlannedAsset, read: { key: string; caption: string | null }): Promise<ReadOutcome> {
    const off: ReadFacts = factsOf(0, 0, ['off']);
    if (!this.vision.enabled) return { ok: false, status: 'unsupported', reason: VISION_STATUS.switchedOff, facts: off };
    if (!this.storage.isConfigured) return { ok: false, status: 'failed', reason: READ_REASONS.storageOff };
    const cap = this.ai.tutorVision.maxImageBytes;
    const got = await this.bytes(read.key, cap);
    if ('missing' in got) return { ok: false, status: 'failed', reason: READ_REASONS.missing };
    if ('tooLarge' in got) {
      return { ok: false, status: 'skipped_too_large', reason: `This file is larger than the ${formatMb(cap)} the tutor reads.`, facts: factsOf(0, 0, ['too_large']) };
    }
    const contentHash = createHash('sha256').update(got.bytes).digest('hex');
    const limit = this.vision.pictureLimit(got.bytes);
    if (limit === 'format') return { ok: false, status: 'unsupported', reason: VISION_STATUS.imageFormat, contentHash, facts: factsOf(0, 0, ['format']) };
    if (limit) {
      const mp = Math.floor(this.ai.tutorVision.maxImagePixels / 1_000_000);
      return { ok: false, status: 'unsupported', reason: VISION_STATUS.imagePixels(mp), contentHash, facts: factsOf(0, 0, ['too_large']) };
    }
    const outcome = (await this.vision.reader(asset.organizationId).pictures([{ id: 'image', bytes: got.bytes }])).get('image');
    if (!outcome || !outcome.ok) {
      const why = outcome?.why ?? 'failed';
      if (why === 'budget') {
        return { ok: false, status: 'unsupported', reason: VISION_STATUS.budget(this.vision.monthlyUsd), contentHash, facts: factsOf(0, 0, ['budget']) };
      }
      return { ok: false, status: 'failed', reason: VISION_STATUS.imageFailed, contentHash, facts: factsOf(0, 0, ['failed']) };
    }
    const note = outcome.note;
    const facts = factsOf(1, 0, []);
    if (isAnswerKeyPicture(note)) {
      return { ok: true, contentHash, extraction: { blocks: [], quarantinedBlocks: 1, partialReasons: [], emptyReason: VISION_STATUS.leftOut, leftOutReason: null, facts } };
    }
    if (isBlankNote(note)) {
      return { ok: true, contentHash, extraction: { blocks: [], quarantinedBlocks: 0, partialReasons: [], noTextReason: 'The picture reader found nothing on this image to describe.', facts } };
    }
    const caption = read.caption ? read.caption.slice(0, 120) : null;
    return {
      ok: true,
      contentHash,
      extraction: {
        blocks: [{
          text: pictureText(note, caption ? `Picture: ${caption}` : 'Picture'),
          kind: note.kind === 'table' ? 'table' : 'paragraph',
          heading: caption,
          locator: { asset_id: asset.assetRef, image_caption: caption },
        }],
        quarantinedBlocks: 0,
        partialReasons: [],
        summary: note.text ? VISION_STATUS.imageRead : VISION_STATUS.imageNoText,
        facts,
      },
    };
  }

  /**
   * One step of a video read (the 'tutor-video-*' queues). When the read is
   * finished — or ended early (failed, over budget) — every source waiting on
   * it is read again from the cache, in this job.
   */
  async runVideoJob(name: string, job: VideoJob): Promise<string[]> {
    const refs = [...new Set(await this.video.runJob(name, job))];
    for (const assetRef of refs) await this.process({ assetRef, reason: 'video read' });
    return refs;
  }

  /**
   * A package's caption-free videos, read by the same pipeline as a plain
   * video lesson: ffmpeg opens a presigned link to the package object (the
   * file never passes through this process's memory), the read is cached by
   * the owner org + the object's ETag and size (the same file in a lesson and
   * a package is read and charged once), and the monthly allowance, the
   * 3-hour limit and TUTOR_VIDEO_ENABLED apply unchanged. Only the object key
   * is passed on: no package, lesson or person name reaches the AI.
   */
  private packageVideoReader(organizationId: number, prefix: string): PackageVideoReader {
    return {
      read: async (path): Promise<PackageVideoOutcome> => {
        const out = await this.video.read({ organizationId }, { key: `${prefix}${path}`, media: 'video' });
        if (out.ok === true) return { ok: true, extraction: out.extraction };
        if (out.ok === 'pending') return { ok: 'pending', contentHash: out.contentHash, reason: out.reason };
        return { ok: false, why: videoWhy(out.reason) };
      },
    };
  }

  /**
   * A package's files in object storage, read with the same byte cap as
   * every other file. The listing is taken once per read.
   */
  private packageSource(prefix: string): PackageSource {
    let listing: Promise<string[]> | null = null;
    return {
      list: () => {
        listing ??= this.storage.listPrefix(prefix).then((keys) => keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
        return listing;
      },
      read: async (path, cap) => {
        const got = await this.bytes(`${prefix}${path}`, cap).catch((error: unknown) => {
          throw new PackageStorageError('storage', { cause: error });
        });
        if ('missing' in got) return null;
        if ('tooLarge' in got) return { tooLarge: true };
        return { bytes: got.bytes };
      },
    };
  }

  /** Read an object with a byte cap, never buffering more than the cap. */
  private async bytes(key: string, cap: number): Promise<BytesResult> {
    const obj = await this.storage.getObjectStream(key);
    if (!obj) return { missing: true };
    if (obj.contentLength !== null && obj.contentLength > cap) {
      (obj.stream as Readable).destroy();
      return { tooLarge: obj.contentLength };
    }
    const parts: Buffer[] = [];
    let total = 0;
    for await (const part of obj.stream as AsyncIterable<Buffer>) {
      total += part.length;
      if (total > cap) {
        (obj.stream as Readable).destroy();
        return { tooLarge: total };
      }
      parts.push(Buffer.from(part));
    }
    return { bytes: Buffer.concat(parts) };
  }

  /**
   * The nightly reconcile ('tutor-ingest-reconcile'):
   *  1. delete sources of lessons that are gone, inactive, staged, quiz or
   *     session, and of resources that were deleted;
   *  2. re-plan every indexable lesson and course file whose gate is open and
   *     queue what changed, failed, or was lost in the queue;
   *  3. re-queue sources whose chunks lack vectors from the current model
   *     (semantic search switched on later, or a failed embedding call);
   *  4. drop cached package reads of deleted packages or older readers;
   *  5. re-queue sources whose pictures / narration wait on the monthly
   *     allowance, failed at the model, or (vision now on) were switched off.
   */
  async reconcile(): Promise<{ removed: number; queued: number }> {
    let removed = await this.repository.deleteIneligibleLessonSources();
    removed += await this.repository.deleteOrphanResourceSources();
    await this.repository.deleteStaleScormCache([scormCacheExtractor(false), scormCacheExtractor(true)]);
    let queued = 0;
    if (!this.ai.enabled) return { removed, queued };

    let after = 0;
    for (;;) {
      const ids = await this.repository.gatedLessonIds(after, 200);
      if (!ids.length) break;
      queued += await this.queue.syncLessons(ids, { reason: 'reconcile' });
      after = ids[ids.length - 1];
    }
    for (const courseId of await this.repository.gatedCourseIdsWithResources()) {
      queued += await this.queue.syncCourseResources(await this.repository.courseResourceIds([courseId]), { reason: 'reconcile' });
    }

    // Videos: lost steps re-sent, unread parts retried, finished reads applied;
    // sources held by last month's video budget are read again.
    for (const ref of await this.video.reconcile()) await this.process({ assetRef: ref, reason: 'reconcile: video' });
    for (const ref of await this.repository.sourceRefsWithReason('unsupported', VIDEO_STATUS.budgetPrefix)) {
      const resolved = await this.resolve(ref);
      if (!resolved?.gateOpen) continue;
      await this.queue.requeueAsset(resolved.asset, 'reconcile: video budget');
      queued++;
    }

    // Pictures and narration: held by the allowance or failed at the model are
    // read again; once vision is switched on, so is everything it skipped.
    // Packages whose videos were skipped while video reading was off are read once it is on.
    const kinds: Array<'off' | 'budget' | 'failed' | 'video_off'> = ['budget', 'failed'];
    if (this.vision.enabled) kinds.push('off');
    if (this.ai.tutorVideo.enabled) kinds.push('video_off');
    for (const ref of await this.repository.sourceRefsToRetry(kinds)) {
      const resolved = await this.resolve(ref);
      if (!resolved?.gateOpen) continue;
      await this.queue.requeueAsset(resolved.asset, 'reconcile: pictures and narration');
      queued++;
    }

    const model = this.embeddings.model;
    if (model && this.embeddings.isEnabled() && (await this.writer.hasEmbeddingColumn())) {
      for (const ref of await this.repository.sourcesMissingEmbeddings(model, 5000)) {
        const resolved = await this.resolve(ref);
        if (!resolved?.gateOpen) continue;
        await this.queue.requeueAsset(resolved.asset, 'reconcile: embeddings');
        queued++;
      }
    }
    await this.queue.drain();
    this.logger.log(`Tutor reconcile: ${removed} sources removed, ${queued} reads queued.`);
    return { removed, queued };
  }
}
