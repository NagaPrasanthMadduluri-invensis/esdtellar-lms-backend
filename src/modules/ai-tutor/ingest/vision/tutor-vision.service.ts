import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AppConfig } from '@/config/configuration';
import { AiClientService } from '@/modules/ai/ai-client.service';
import { AiUsageRepository } from '@/modules/ai/ai-usage.repository';

import { TutorIngestRepository } from '../tutor-ingest.repository';
import { FfmpegMissingError, toSpeechMp3 } from '../video/ffmpeg';
import { sentencesOf } from '../video/transcript';
import { VIDEO_USAGE_FEATURE } from '../video/video.types';
import { imageInfo, SENDABLE } from './image-info';
import { PICTURE_SYSTEM, pictureNote } from './picture-notes';
import { transcribeChecked } from './speech';
import { readImageBatch } from './vision-client';
import {
  PICTURES_PER_BATCH,
  VISION_CACHE,
  VISION_USAGE_FEATURE,
  type MediaReader,
  type NarrationOutcome,
  type NarrationRequest,
  type PictureNote,
  type PictureOutcome,
  type PictureRequest,
  type UnreadWhy,
} from './vision.types';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Sound files a package's narration may come in (ffmpeg converts each to MP3 first). */
export const NARRATION_EXT = /\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac|wma)$/i;

export interface ReaderOptions {
  /** Called after each model call with what is done so far (the source shows it while 'running'). */
  progress?: (done: number, total: number) => Promise<void> | void;
  /** When the job started (ms); model calls stop after `jobSeconds` and the rest is 'later'. */
  startedAt?: number;
}

/** A reader for one asset, with its own count limits; `stats` says what it did. */
export interface AssetMediaReader extends MediaReader {
  readonly stats: { pictureCalls: number; narrationCalls: number; cached: number };
}

/**
 * Reads pictures with the vision model and narration with the speech models,
 * for one asset at a time (docs-notes/INGEST-NOTES.md "Pictures, scans and
 * narration").
 *
 *  - Off unless TUTOR_VISION_ENABLED=true (and AI is on): every item is
 *    'off', nothing is sent, nothing is spent.
 *  - Limits from configuration (TUTOR_MAX_VISION_ITEMS, byte and pixel caps,
 *    narration file count / length / bytes); over a limit an item is unread
 *    with a reason, never silently dropped.
 *  - Cached by content: `picture:<sha256>` / `speech:<sha256>` in
 *    `ai_asset_cache`, so the same picture or recording in forty courses is
 *    paid for once. Only successful reads are cached; a failure is tried again
 *    by the nightly reconcile.
 *  - One monthly allowance per org for videos, pictures and narration
 *    (TUTOR_VIDEO_ORG_MONTHLY_USD): checked before every call; usage is
 *    logged as `tutor_ingest_vision` against the content owner's org.
 *  - A time budget per job (`jobSeconds`): items not reached are 'later' and
 *    the ingest job hands over to the next one, which finds the cache.
 */
@Injectable()
export class TutorVisionService {
  private readonly logger = new Logger('TutorVision');

  constructor(
    private readonly config: ConfigService,
    private readonly repository: TutorIngestRepository,
    private readonly ai: AiClientService,
    private readonly usage: AiUsageRepository,
  ) {}

  private get aiCfg(): AppConfig['ai'] {
    return this.config.getOrThrow<AppConfig['ai']>('ai');
  }

  /** Pictures and narration may be read: the switch is on and so is AI. */
  get enabled(): boolean {
    return this.aiCfg.tutorVision.enabled && this.ai.isEnabled();
  }

  /** The per-org monthly allowance (US$), shared with video reading. */
  get monthlyUsd(): number {
    return this.aiCfg.tutorVideo.orgMonthlyUsd;
  }

  async overBudget(organizationId: number): Promise<boolean> {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const spent = (await this.usage.costSince(organizationId, VIDEO_USAGE_FEATURE, monthStart))
      + (await this.usage.costSince(organizationId, VISION_USAGE_FEATURE, monthStart));
    return spent >= this.monthlyUsd;
  }

  /** A reader for one asset owned by `organizationId`. */
  reader(organizationId: number, opts: ReaderOptions = {}): AssetMediaReader {
    const startedAt = opts.startedAt ?? Date.now();
    const cfg = this.aiCfg.tutorVision;
    const outOfTime = () => Date.now() - startedAt > cfg.jobSeconds * 1000;
    let picturesSeen = 0;
    let narrationSeen = 0;
    const stats = { pictureCalls: 0, narrationCalls: 0, cached: 0 };
    const usage = { organizationId, userId: null, feature: VISION_USAGE_FEATURE };
    const model = this.aiCfg.visionModel;
    const enabled = this.enabled;

    const pictures = async (items: PictureRequest[]): Promise<Map<string, PictureOutcome>> => {
      const out = new Map<string, PictureOutcome>();
      // The same picture twice (a logo on every slide) is one read.
      const groups = new Map<string, { ids: string[]; bytes: Buffer; mime: string; outcome?: PictureOutcome }>();
      for (const item of items) {
        if (!enabled) {
          out.set(item.id, { ok: false, why: 'off' });
          continue;
        }
        const why = this.pictureLimit(item.bytes);
        if (why) {
          out.set(item.id, { ok: false, why });
          continue;
        }
        const key = `picture:${sha256(item.bytes)}`;
        const known = groups.get(key);
        if (known) {
          known.ids.push(item.id);
          continue;
        }
        if (picturesSeen >= cfg.maxItemsPerAsset) {
          out.set(item.id, { ok: false, why: 'limit' });
          continue;
        }
        picturesSeen++;
        const group: { ids: string[]; bytes: Buffer; mime: string; outcome?: PictureOutcome } = {
          ids: [item.id], bytes: item.bytes, mime: SENDABLE[imageInfo(item.bytes)!.format]!,
        };
        groups.set(key, group);
        const cached = (await this.repository.cachedOutput(key, VISION_CACHE.picture(model))) as PictureNote | null;
        if (cached && typeof cached.text === 'string') {
          stats.cached++;
          group.outcome = { ok: true, note: cached };
        }
      }

      const todo = [...groups.entries()].filter(([, g]) => !g.outcome);
      let done = 0;
      for (let i = 0; i < todo.length; i += PICTURES_PER_BATCH) {
        const batch = todo.slice(i, i + PICTURES_PER_BATCH);
        const stop: UnreadWhy | null = outOfTime() ? 'later' : (await this.overBudget(organizationId)) ? 'budget' : null;
        if (stop) {
          for (const [, g] of todo.slice(i)) g.outcome = { ok: false, why: stop };
          break;
        }
        stats.pictureCalls++;
        const reply = await readImageBatch(this.ai, batch.map(([, g], k) => ({ label: `Picture ${k + 1}`, mime: g.mime, bytes: g.bytes })), {
          system: PICTURE_SYSTEM,
          schemaName: 'pictures',
          labelKey: 'label',
          fields: ['kind', 'on_screen_text', 'visual'],
          intro: `${batch.length} picture(s) follow, each after its label. Return one item per picture, label = the label.`,
          model,
          usage,
          maxTokens: 4000 + 1000 * batch.length,
        });
        const notes = reply ? matchLabels(reply, batch.length) : [];
        for (const [k, [key, g]] of batch.entries()) {
          const note = notes[k];
          if (note) await this.repository.storeOutput(key, VISION_CACHE.picture(model), note);
          g.outcome = note ? { ok: true, note } : { ok: false, why: 'failed' };
        }
        done += batch.length;
        await opts.progress?.(done, todo.length);
      }
      for (const g of groups.values()) for (const id of g.ids) out.set(id, g.outcome ?? { ok: false, why: 'failed' });
      return out;
    };

    const narration = async (items: NarrationRequest[]): Promise<Map<string, NarrationOutcome>> => {
      const out = new Map<string, NarrationOutcome>();
      const video = this.aiCfg.tutorVideo;
      let notSetUp = false;
      const seen = new Map<string, string>();
      let workDir: string | null = null;
      try {
        for (const item of items) {
          if (!enabled) {
            out.set(item.id, { ok: false, why: 'off' });
            continue;
          }
          if (!item.bytes.length) {
            out.set(item.id, { ok: false, why: 'missing' });
            continue;
          }
          if (item.bytes.length > cfg.maxNarrationBytes) {
            out.set(item.id, { ok: false, why: 'too_large' });
            continue;
          }
          const key = `speech:${sha256(item.bytes)}`;
          const twin = seen.get(key);
          if (twin !== undefined) {
            out.set(item.id, out.get(twin)!);
            continue;
          }
          seen.set(key, item.id);
          if (narrationSeen >= cfg.maxNarrationFiles) {
            out.set(item.id, { ok: false, why: 'limit' });
            continue;
          }
          narrationSeen++;
          const cached = (await this.repository.cachedOutput(key, VISION_CACHE.narration)) as NarrationOutcome | null;
          if (cached && cached.ok) {
            stats.cached++;
            out.set(item.id, cached);
            continue;
          }
          if (notSetUp) {
            out.set(item.id, { ok: false, why: 'not_set_up' });
            continue;
          }
          const stop: UnreadWhy | null = outOfTime() ? 'later' : (await this.overBudget(organizationId)) ? 'budget' : null;
          if (stop) {
            out.set(item.id, { ok: false, why: stop });
            continue;
          }
          workDir ??= await mkdtemp(join(tmpdir(), 'tutor-narration-'));
          const ext = (extname(item.name).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin').slice(0, 6);
          const input = join(workDir, `in${ext}`);
          const output = join(workDir, 'out.mp3');
          await writeFile(input, item.bytes);
          let seconds: number;
          let truncated: boolean;
          try {
            const r = await toSpeechMp3({ ffmpegPath: video.ffmpegPath, input, output, maxSeconds: cfg.maxNarrationSeconds });
            seconds = Math.min(r.durationSeconds ?? cfg.maxNarrationSeconds, cfg.maxNarrationSeconds);
            truncated = r.truncated;
          } catch (error) {
            if (error instanceof FfmpegMissingError) {
              this.logger.error(`${error.message}: narration in packages is not read (set FFMPEG_PATH).`);
              notSetUp = true;
              out.set(item.id, { ok: false, why: 'not_set_up' });
            } else {
              out.set(item.id, { ok: false, why: 'format' });
            }
            continue;
          }
          stats.narrationCalls++;
          const heard = await transcribeChecked(this.ai, video, {
            audioBase64: (await readFile(output)).toString('base64'), seconds, usage, what: 'a narration file',
          }, this.logger);
          if (!heard) {
            out.set(item.id, { ok: false, why: 'failed' });
            continue;
          }
          const result: NarrationOutcome = { ok: true, text: sentencesOf(heard.words).map((s) => s.text).join(' '), seconds: Math.round(seconds), truncated };
          await this.repository.storeOutput(key, VISION_CACHE.narration, result);
          out.set(item.id, result);
        }
      } finally {
        if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
      return out;
    };

    return { picturesOn: enabled, pictures, narration, stats };
  }

  /** Why a picture cannot be sent (format, bytes, pixels), or null. */
  pictureLimit(bytes: Buffer): UnreadWhy | null {
    const cfg = this.aiCfg.tutorVision;
    if (bytes.length > cfg.maxImageBytes) return 'too_large';
    const info = imageInfo(bytes);
    if (!info || !SENDABLE[info.format]) return 'format';
    if (!info.width || !info.height) return 'format';
    if (info.width * info.height > cfg.maxImagePixels) return 'too_large';
    return null;
  }
}

/**
 * Reply items → one note per picture sent, by the "Picture N" label echoed
 * back (else by position). The model never decides which picture a note
 * belongs to beyond its label; a picture it skipped has none.
 */
export function matchLabels(items: Array<Record<string, unknown>>, count: number): Array<PictureNote | undefined> {
  const out: Array<PictureNote | undefined> = new Array(count).fill(undefined);
  const free = (i: number) => i >= 0 && i < count && out[i] === undefined;
  items.forEach((item, pos) => {
    const n = typeof item.label === 'string' ? /(\d+)/.exec(item.label)?.[1] : undefined;
    let i = n ? Number(n) - 1 : -1;
    if (!free(i)) i = free(pos) ? pos : out.findIndex((x) => x === undefined);
    if (i < 0) return;
    out[i] = pictureNote(item);
  });
  return out;
}
