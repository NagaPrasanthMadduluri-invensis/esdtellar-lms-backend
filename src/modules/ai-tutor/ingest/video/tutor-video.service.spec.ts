import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import type { ConfigService } from '@nestjs/config';

import type { AiClientService } from '@/modules/ai/ai-client.service';
import type { AiUsageRepository } from '@/modules/ai/ai-usage.repository';
import type { R2StorageService } from '@/modules/media/storage/r2-storage.service';

import type { TutorIngestQueue } from '../tutor-ingest.queue';
import type { TutorIngestRepository } from '../tutor-ingest.repository';
import { frameNotes, TutorVideoService, VIDEO_STATUS, videoCacheKey } from './tutor-video.service';
import { VIDEO_CACHE, VIDEO_QUEUES, type VideoPlan, type VideoRead } from './video.types';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** ai_asset_cache in memory, with the LIKE patterns the service uses. */
class FakeRepo {
  rows = new Map<string, unknown>();
  refs: string[] = ['lesson:1:video'];
  private k = (h: string, e: string) => `${h}|${e}`;
  like = (e: string, p: string) => new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`).test(e);
  async cachedOutput(h: string, e: string) { return this.rows.get(this.k(h, e)) ?? null; }
  async storeOutput(h: string, e: string, o: unknown) { this.rows.set(this.k(h, e), JSON.parse(JSON.stringify(o))); }
  async storeOutputIfAbsent(h: string, e: string, o: unknown) {
    if (this.rows.has(this.k(h, e))) return false;
    await this.storeOutput(h, e, o);
    return true;
  }
  private entries(h: string) {
    return [...this.rows.entries()].filter(([k]) => k.startsWith(`${h}|`)).map(([k, output]) => ({ extractor: k.slice(h.length + 1), output }));
  }
  async cachedOutputsLike(h: string, p: string) { return this.entries(h).filter((r) => this.like(r.extractor, p)); }
  async countCachedLike(h: string, ps: string[]) { return this.entries(h).filter((r) => ps.some((p) => this.like(r.extractor, p))).length; }
  async deleteCached(h: string, es: string[]) { for (const e of es) this.rows.delete(this.k(h, e)); }
  async deleteCachedLike(h: string, ps: string[]) { for (const r of this.entries(h)) if (ps.some((p) => this.like(r.extractor, p))) this.rows.delete(this.k(h, r.extractor)); }
  async sourceRefsByHash() { return this.refs; }
}

function setup(over: { spent?: number; transcribe?: jest.Mock; complete?: jest.Mock; enabled?: boolean } = {}) {
  const repo = new FakeRepo();
  const objects = new Map<string, Buffer>();
  const storage = {
    isConfigured: true,
    statObject: jest.fn(async () => ({ size: 1234, contentType: 'video/mp4', etag: '0123456789abcdef0123456789abcdef' })),
    getObjectStream: jest.fn(async (key: string) => (objects.has(key) ? { stream: Readable.from([objects.get(key)!]), contentType: null, contentLength: null, etag: null } : null)),
    deletePrefix: jest.fn(async () => undefined),
    putObject: jest.fn(async () => undefined),
  };
  const ai = { transcribe: over.transcribe ?? jest.fn(), completeJson: over.complete ?? jest.fn() };
  const usage = { costSince: jest.fn(async () => over.spent ?? 0) };
  const queue = { sendVideoJob: jest.fn(async () => undefined) };
  const config = {
    getOrThrow: () => ({
      visionModel: 'google/gemini-3.8-flash',
      tutorVideo: {
        enabled: over.enabled ?? true, ffmpegPath: 'ffmpeg', transcribeModel: 'elevenlabs/scribe-v2', transcribeFallbackModel: 'qwen/qwen3-asr-1.7b',
        transcribeFallbackProvider: 'deepinfra', maxSeconds: 10800, orgMonthlyUsd: 25, partSeconds: 600, overlapSeconds: 15,
        urlTtlSeconds: 10800, threads: 2,
      },
    }),
  };
  const service = new TutorVideoService(
    config as unknown as ConfigService, repo as unknown as TutorIngestRepository, storage as unknown as R2StorageService,
    ai as unknown as AiClientService, usage as unknown as AiUsageRepository, queue as unknown as TutorIngestQueue,
  );
  return { service, repo, storage, ai, usage, queue, objects };
}

const KEY = videoCacheKey(7, 'lessons/1/video/a.mp4', { size: 1234, etag: '0123456789abcdef0123456789abcdef' });

function prepared(over: Partial<VideoPlan> = {}): VideoPlan {
  return {
    state: 'prepared', attempts: 1, startedAt: new Date().toISOString(), organizationId: 7, sourceKey: 'lessons/1/video/a.mp4',
    media: 'video', storagePrefix: 'ai-video/x/', durationSeconds: 1200, readSeconds: 1200, truncated: false, hasAudio: true,
    hasVideo: true, partSeconds: 600, overlapSeconds: 15, parts: 2, frames: [0, 40], batches: 1, ...over,
  };
}

const words = (n: number, from = 1) => ({
  text: Array.from({ length: n }, (_, i) => `word${i}${i === n - 1 ? '.' : ''}`).join(' '),
  words: Array.from({ length: n }, (_, i) => ({ word: `word${i}`, type: 'word', start: from + i, end: from + i + 0.5 })),
  usage: { seconds: 600, cost: 0.03 },
});

describe('videoCacheKey', () => {
  it('a single-part ETag is the bytes\' MD5: same file, same key; a multipart ETag falls back to the object key; scoped by org', () => {
    expect(videoCacheKey(7, 'a.mp4', { size: 9, etag: 'ABCDEF0123456789ABCDEF0123456789' })).toBe('video:7:md5:abcdef0123456789abcdef0123456789:9');
    expect(videoCacheKey(7, 'b.mp4', { size: 9, etag: 'abcdef0123456789abcdef0123456789' })).toBe(videoCacheKey(7, 'a.mp4', { size: 9, etag: 'abcdef0123456789abcdef0123456789' }));
    expect(videoCacheKey(7, 'a.mp4', { size: 9, etag: 'abcdef0123456789abcdef0123456789-3' })).toBe('video:7:key:a.mp4:abcdef0123456789abcdef0123456789-3:9');
    expect(videoCacheKey(8, 'a.mp4', { size: 9, etag: 'abcdef0123456789abcdef0123456789' })).not.toBe(videoCacheKey(7, 'a.mp4', { size: 9, etag: 'abcdef0123456789abcdef0123456789' }));
  });
});

describe('TutorVideoService.read', () => {
  it('starts one read: a plan, one prepare job; later calls wait without sending more', async () => {
    const { service, repo, queue } = setup();
    const first = await service.read({ organizationId: 7 }, { key: 'lessons/1/video/a.mp4', media: 'video' });
    expect(first).toEqual({ ok: 'pending', contentHash: sha(KEY), reason: VIDEO_STATUS.reading });
    expect(queue.sendVideoJob).toHaveBeenCalledWith(VIDEO_QUEUES.prepare, { key: KEY }, 7);
    expect(((await repo.cachedOutput(KEY, VIDEO_CACHE.plan)) as VideoPlan).state).toBe('preparing');
    expect((await service.read({ organizationId: 7 }, { key: 'lessons/1/video/a.mp4', media: 'video' })).ok).toBe('pending');
    expect(queue.sendVideoJob).toHaveBeenCalledTimes(1);
  });

  it('over the monthly allowance: unsupported with a plain reason, nothing sent', async () => {
    const { service, queue } = setup({ spent: 25.01 });
    const r = await service.read({ organizationId: 7 }, { key: 'lessons/1/video/a.mp4', media: 'video' });
    expect(r).toEqual({ ok: false, status: 'unsupported', reason: VIDEO_STATUS.budget(25), contentHash: sha(KEY) });
    expect(VIDEO_STATUS.budget(25).startsWith(VIDEO_STATUS.budgetPrefix)).toBe(true);
    expect(queue.sendVideoJob).not.toHaveBeenCalled();
  });

  it('switched off on the server: unsupported, nothing opened or sent', async () => {
    const { service, storage, queue } = setup({ enabled: false });
    expect(await service.read({ organizationId: 7 }, { key: 'a.mp4', media: 'video' })).toEqual({ ok: false, status: 'unsupported', reason: VIDEO_STATUS.switchedOff });
    expect(storage.statObject).not.toHaveBeenCalled();
    expect(queue.sendVideoJob).not.toHaveBeenCalled();
  });

  it('a cached read is used at once (no job, no model call)', async () => {
    const { service, repo, queue, usage } = setup();
    const done: VideoRead = { media: 'video', sentences: [{ start: 0, end: 5, text: 'Hello there.' }], frames: [], durationSeconds: 5, readSeconds: 5,
      truncated: false, hasAudio: true, hasVideo: true, words: 12, partsFailed: 0, partsTotal: 1, batchesFailed: 0, batchesTotal: 0 };
    await repo.storeOutput(KEY, VIDEO_CACHE.read, done);
    const r = await service.read({ organizationId: 7 }, { key: 'lessons/1/video/a.mp4', media: 'video' });
    expect(r.ok).toBe(true);
    expect(queue.sendVideoJob).not.toHaveBeenCalled();
    expect(usage.costSince).not.toHaveBeenCalled();
  });
});

describe('TutorVideoService jobs', () => {
  it('transcribe: a bad reply is retried once on the main model, then the fallback pinned to DeepInfra', async () => {
    const transcribe = jest.fn()
      .mockResolvedValueOnce({ text: 'words but no timings', words: [] })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(words(20));
    const { service, repo, objects } = setup({ transcribe });
    await repo.storeOutput(KEY, VIDEO_CACHE.plan, prepared());
    objects.set('ai-video/x/a_000.mp3', Buffer.from('mp3 bytes'));
    await service.transcribe({ key: KEY, index: 0 });
    expect(transcribe.mock.calls.map((c) => [c[0].model, c[0].provider])).toEqual([
      ['elevenlabs/scribe-v2', undefined],
      ['elevenlabs/scribe-v2', undefined],
      ['qwen/qwen3-asr-1.7b', { only: ['deepinfra'], allow_fallbacks: false }],
    ]);
    // Only the audio and the ledger context leave: no lesson title, no person.
    expect(transcribe.mock.calls[0][0]).toEqual(expect.objectContaining({
      audioBase64: Buffer.from('mp3 bytes').toString('base64'), format: 'mp3',
      usage: { organizationId: 7, userId: null, feature: 'tutor_ingest_video' },
    }));
    expect(await repo.cachedOutput(KEY, VIDEO_CACHE.part(0))).toEqual(expect.objectContaining({ ok: true, model: 'qwen/qwen3-asr-1.7b' }));
  });

  it('frames: labelled images, strict schema, low reasoning, no temperature; times are ours, not the model\'s', async () => {
    const complete = jest.fn().mockResolvedValue({ frames: [
      { t: '00:00', kind: 'Slide', on_screen_text: 'Title', visual: '' },
      { t: '07:77', kind: 'code', on_screen_text: 'x = 1', visual: '' },
    ] });
    const { service, repo, objects, queue } = setup({ complete });
    await repo.storeOutput(KEY, VIDEO_CACHE.plan, prepared());
    objects.set('ai-video/x/f_000000.jpg', Buffer.from('jpeg0'));
    objects.set('ai-video/x/f_000040.jpg', Buffer.from('jpeg40'));
    await service.frames({ key: KEY, index: 0 });
    const params = complete.mock.calls[0][0];
    expect(params).toEqual(expect.objectContaining({ model: 'google/gemini-3.8-flash', temperature: null, reasoning: { effort: 'low' }, maxTokens: 8000 }));
    expect(params.jsonSchema.name).toBe('frames');
    expect(params.user.filter((p: { type: string }) => p.type === 'text').map((p: { text: string }) => p.text)).toEqual([
      '2 frame(s) follow, each labelled with its time. Return one item per frame, t = the label.', 'Frame at 00:00', 'Frame at 00:40',
    ]);
    expect(params.user[2]).toEqual({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${Buffer.from('jpeg0').toString('base64')}` } });
    expect(await repo.cachedOutput(KEY, VIDEO_CACHE.batch(0))).toEqual({ ok: true, notes: [
      { t: 0, kind: 'slide', text: 'Title', visual: '' },
      { t: 40, kind: 'code', text: 'x = 1', visual: '' },
    ] });
    // 1 of 3 pieces done: no assemble yet.
    expect(queue.sendVideoJob).not.toHaveBeenCalledWith(VIDEO_QUEUES.assemble, expect.anything(), expect.anything());
  });

  it('the last piece sends assemble; assemble stitches, caches the read and cleans up; sources re-read', async () => {
    const { service, repo, queue, storage } = setup();
    await repo.storeOutput(KEY, VIDEO_CACHE.plan, prepared());
    await repo.storeOutput(KEY, VIDEO_CACHE.part(0), { ok: true, model: 'm', words: [{ text: 'Hello.', start: 1, end: 2 }, { text: 'Seam.', start: 606, end: 607 }] });
    await repo.storeOutput(KEY, VIDEO_CACHE.batch(0), { ok: true, notes: [{ t: 0, kind: 'slide', text: 'Title', visual: '' }] });
    const transcribe = jest.fn();
    (service as unknown as { ai: { transcribe: jest.Mock } }).ai.transcribe = transcribe.mockResolvedValue({
      text: 'Seam. Bye.', words: [{ word: 'Seam', type: 'word', start: 6, end: 7 }, { word: 'Bye', type: 'word', start: 100, end: 101 }],
    });
    const objects = (storage.getObjectStream as jest.Mock);
    objects.mockResolvedValue({ stream: Readable.from([Buffer.from('mp3')]), contentType: null, contentLength: null, etag: null });
    await service.transcribe({ key: KEY, index: 1 });
    expect(queue.sendVideoJob).toHaveBeenCalledWith(VIDEO_QUEUES.assemble, { key: KEY }, 7);

    expect(await service.assemble({ key: KEY })).toEqual(['lesson:1:video']);
    const read = (await repo.cachedOutput(KEY, VIDEO_CACHE.read)) as VideoRead;
    expect(read.sentences.map((s) => s.text)).toEqual(['Hello.', 'Seam.', 'Bye.']); // the seam word once
    expect(read.frames.length).toBe(1);
    expect(await repo.cachedOutput(KEY, VIDEO_CACHE.plan)).toBeNull();
    expect(storage.deletePrefix).toHaveBeenCalledWith('ai-video/x/');
  });

  it('a part that could not be read: the read is partial and the plan is kept for tonight\'s retry', async () => {
    const { service, repo, storage } = setup();
    await repo.storeOutput(KEY, VIDEO_CACHE.plan, prepared({ batches: 0, frames: [] }));
    await repo.storeOutput(KEY, VIDEO_CACHE.part(0), { ok: true, model: 'm', words: [{ text: 'Hello.', start: 1, end: 2 }] });
    await repo.storeOutput(KEY, VIDEO_CACHE.part(1), { ok: false });
    await service.assemble({ key: KEY });
    expect(((await repo.cachedOutput(KEY, VIDEO_CACHE.read)) as VideoRead).partsFailed).toBe(1);
    expect(await repo.cachedOutput(KEY, VIDEO_CACHE.plan)).not.toBeNull();
    expect(storage.deletePrefix).not.toHaveBeenCalled();
  });
});

describe('frameNotes', () => {
  it('matches labels to the frames sent (±2 s), else by position; drops extras; null when empty', () => {
    expect(frameNotes([{ t: '00:41', kind: 'ui', on_screen_text: 'b', visual: 'v' }, { t: 'garbage', kind: 'slide', on_screen_text: 'a', visual: '' }], [10, 40]))
      .toEqual([{ t: 40, kind: 'ui', text: 'b', visual: 'v' }, { t: 10, kind: 'slide', text: 'a', visual: '' }]);
    expect(frameNotes([{ t: '00:10' }, { t: '00:10' }, { t: '00:10' }], [10])).toEqual([{ t: 10, kind: 'other', text: '', visual: '' }]);
    expect(frameNotes([], [10])).toBeNull();
  });
});
