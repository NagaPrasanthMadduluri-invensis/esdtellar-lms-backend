import type { ConfigService } from '@nestjs/config';

import type { AiClientService } from '@/modules/ai/ai-client.service';
import type { AiUsageRepository } from '@/modules/ai/ai-usage.repository';

import { findFfmpeg, pngHeader, tone } from '../../../../../test/fixtures/media-files';
import type { TutorIngestRepository } from '../tutor-ingest.repository';
import { matchLabels, TutorVisionService } from './tutor-vision.service';
import { VISION_CACHE, VISION_USAGE_FEATURE } from './vision.types';

const MODEL = 'google/gemini-3.8-flash';

function setup(over: { enabled?: boolean; spent?: number; complete?: jest.Mock; transcribe?: jest.Mock; ffmpegPath?: string; maxItems?: number; jobSeconds?: number } = {}) {
  const rows = new Map<string, unknown>();
  const repo = {
    cachedOutput: jest.fn(async (h: string, e: string) => rows.get(`${h}|${e}`) ?? null),
    storeOutput: jest.fn(async (h: string, e: string, o: unknown) => void rows.set(`${h}|${e}`, JSON.parse(JSON.stringify(o)))),
  };
  const complete = over.complete ?? jest.fn(async (p: { user: Array<{ type: string; text?: string }> }) => ({
    pictures: p.user.filter((x) => x.type === 'text' && /^Picture \d+$/.test(x.text ?? '')).map((x) => ({
      label: x.text, kind: 'slide', on_screen_text: `Text of ${x.text}`, visual: 'A slide.',
    })),
  }));
  const ai = { isEnabled: () => true, completeJson: complete, transcribe: over.transcribe ?? jest.fn() };
  const usage = { costSince: jest.fn(async () => over.spent ?? 0) };
  const config = {
    getOrThrow: () => ({
      visionModel: MODEL,
      tutorVideo: {
        ffmpegPath: over.ffmpegPath ?? findFfmpeg() ?? 'ffmpeg', transcribeModel: 'elevenlabs/scribe-v2',
        transcribeFallbackModel: 'qwen/qwen3-asr-1.7b', transcribeFallbackProvider: 'deepinfra', orgMonthlyUsd: 25,
      },
      tutorVision: {
        enabled: over.enabled ?? true, maxItemsPerAsset: over.maxItems ?? 60, maxImageBytes: 1000, maxImagePixels: 4_000_000,
        maxNarrationFiles: 2, maxNarrationSeconds: 900, maxNarrationBytes: 5 * 1024 * 1024, jobSeconds: over.jobSeconds ?? 480,
      },
    }),
  };
  const service = new TutorVisionService(config as unknown as ConfigService, repo as unknown as TutorIngestRepository,
    ai as unknown as AiClientService, usage as unknown as AiUsageRepository);
  return { service, repo, rows, ai, usage, complete };
}

describe('TutorVisionService pictures', () => {
  it('switched off: nothing is sent, every picture is "off"', async () => {
    const { service, complete } = setup({ enabled: false });
    const out = await service.reader(7).pictures([{ id: 'a', bytes: pngHeader(800, 600) }]);
    expect(out.get('a')).toEqual({ ok: false, why: 'off' });
    expect(service.reader(7).picturesOn).toBe(false);
    expect(complete).not.toHaveBeenCalled();
  });

  it('reads in labelled batches, caches by content, sends a duplicate once, logs usage as tutor_ingest_vision', async () => {
    const { service, complete, rows } = setup();
    const progress = jest.fn();
    const reader = service.reader(7, { progress });
    const pics = Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, bytes: pngHeader(800, 600, i) }));
    const out = await reader.pictures([...pics, { id: 'dup', bytes: pngHeader(800, 600, 0) }]);
    expect(complete).toHaveBeenCalledTimes(2); // 6 + 2
    expect(out.get('p0')).toEqual({ ok: true, note: { kind: 'slide', text: 'Text of Picture 1', visual: 'A slide.' } });
    expect(out.get('p7')).toEqual({ ok: true, note: { kind: 'slide', text: 'Text of Picture 2', visual: 'A slide.' } });
    expect(out.get('dup')).toEqual(out.get('p0'));
    expect(complete.mock.calls[0][0]).toEqual(expect.objectContaining({
      model: MODEL, usage: { organizationId: 7, userId: null, feature: VISION_USAGE_FEATURE },
      jsonSchema: expect.objectContaining({ name: 'pictures' }),
    }));
    expect([...rows.keys()].every((k) => k.startsWith('picture:') && k.endsWith(`|${VISION_CACHE.picture(MODEL)}`))).toBe(true);
    expect(progress).toHaveBeenLastCalledWith(8, 8);

    // The same pictures again (another lesson, another course): no call.
    complete.mockClear();
    const again = await service.reader(7).pictures(pics.slice(0, 2));
    expect(again.get('p1')).toEqual(out.get('p1'));
    expect(complete).not.toHaveBeenCalled();
  });

  it('limits: format, bytes, pixels and the per-asset count are unread with a reason, never sent', async () => {
    const { service, complete } = setup({ maxItems: 1 });
    const out = await service.reader(7).pictures([
      { id: 'svg', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') },
      { id: 'big', bytes: Buffer.concat([pngHeader(10, 10), Buffer.alloc(2000)]) },
      { id: 'huge', bytes: pngHeader(5000, 5000) },
      { id: 'ok', bytes: pngHeader(800, 600) },
      { id: 'over', bytes: pngHeader(800, 600, 9) },
    ]);
    expect(Object.fromEntries([...out].map(([k, v]) => [k, v.ok ? 'ok' : v.why]))).toEqual({
      svg: 'format', big: 'too_large', huge: 'too_large', ok: 'ok', over: 'limit',
    });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('over the monthly allowance: "budget"; out of time: "later"; a failed reply: "failed" and not cached', async () => {
    const poor = setup({ spent: 30 });
    expect((await poor.service.reader(7).pictures([{ id: 'a', bytes: pngHeader(800, 600) }])).get('a')).toEqual({ ok: false, why: 'budget' });
    expect(poor.complete).not.toHaveBeenCalled();

    const late = setup();
    const out = await late.service.reader(7, { startedAt: Date.now() - 10 * 60 * 1000 }).pictures([{ id: 'a', bytes: pngHeader(800, 600) }]);
    expect(out.get('a')).toEqual({ ok: false, why: 'later' });

    const broken = setup({ complete: jest.fn(async () => null) });
    expect((await broken.service.reader(7).pictures([{ id: 'a', bytes: pngHeader(800, 600) }])).get('a')).toEqual({ ok: false, why: 'failed' });
    expect(broken.rows.size).toBe(0);
  });

  it('matches notes by the echoed label, else by position', () => {
    const notes = matchLabels([
      { label: 'Picture 2', kind: 'chart', on_screen_text: 'B', visual: '' },
      { label: '??', kind: 'photo', on_screen_text: 'A', visual: '' },
    ], 3);
    expect(notes.map((n) => n?.text)).toEqual(['A', 'B', undefined]);
  });
});

const FF = findFfmpeg();
(FF ? describe : describe.skip)('TutorVisionService narration (real ffmpeg)', () => {
  const words = (n: number) => ({
    text: Array.from({ length: n }, (_, i) => `word${i}${i === n - 1 ? '.' : ''}`).join(' '),
    words: Array.from({ length: n }, (_, i) => ({ word: `word${i}`, type: 'word', start: 0.2 + i * 0.3, end: 0.4 + i * 0.3 })),
  });

  it('converts to the speech MP3, transcribes, caches by content; the pinned fallback after two bad replies', async () => {
    const transcribe = jest.fn()
      .mockResolvedValueOnce({ text: 'Some speech.', words: [] })
      .mockResolvedValueOnce({ text: 'Some speech.', words: [] })
      .mockResolvedValueOnce(words(6));
    const { service, rows } = setup({ transcribe });
    const mp3 = tone(3)!;
    const out = await service.reader(7).narration([{ id: 'n1', bytes: mp3, name: 'story_content/n1.mp3' }]);
    expect(out.get('n1')).toEqual({ ok: true, text: 'word0 word1 word2 word3 word4 word5.', seconds: 3, truncated: false });
    expect(transcribe.mock.calls.map((c) => c[0].model)).toEqual(['elevenlabs/scribe-v2', 'elevenlabs/scribe-v2', 'qwen/qwen3-asr-1.7b']);
    expect(transcribe.mock.calls[2][0].provider).toEqual({ only: ['deepinfra'], allow_fallbacks: false });
    expect(transcribe.mock.calls[0][0]).toEqual(expect.objectContaining({ format: 'mp3', usage: { organizationId: 7, userId: null, feature: VISION_USAGE_FEATURE } }));
    expect([...rows.keys()][0]).toMatch(/^speech:[0-9a-f]{64}\|narration@/);

    transcribe.mockClear();
    const again = await service.reader(7).narration([{ id: 'x', bytes: mp3, name: 'ar/x.mp3' }]);
    expect(again.get('x')).toEqual(out.get('n1'));
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('off, too many files, not a sound file, and no ffmpeg each say why', async () => {
    const off = setup({ enabled: false });
    expect((await off.service.reader(7).narration([{ id: 'a', bytes: Buffer.from('x'), name: 'a.mp3' }])).get('a')).toEqual({ ok: false, why: 'off' });

    const transcribe = jest.fn(async () => words(4));
    const { service } = setup({ transcribe });
    const out = await service.reader(7).narration([
      { id: 'junk', bytes: Buffer.from('not audio at all'), name: 'a.mp3' },
      { id: 't1', bytes: tone(1, 300)!, name: 'b.mp3' },
      { id: 't2', bytes: tone(1, 500)!, name: 'c.mp3' },
    ]);
    expect(out.get('junk')).toEqual({ ok: false, why: 'format' });
    expect(out.get('t1')?.ok).toBe(true);
    expect(out.get('t2')).toEqual({ ok: false, why: 'limit' });

    const none = setup({ ffmpegPath: '/nonexistent/ffmpeg' });
    expect((await none.service.reader(7).narration([{ id: 'a', bytes: tone(1)!, name: 'a.mp3' }])).get('a')).toEqual({ ok: false, why: 'not_set_up' });
  });
});
