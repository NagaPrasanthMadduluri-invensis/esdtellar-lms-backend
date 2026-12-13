/**
 * AI tutor, caption-free video reading (docs-notes/INGEST-NOTES.md "Videos
 * without captions"). A tiny video (four flat-colour "slides" over a tone) is
 * made with ffmpeg's lavfi, put in an in-memory bucket served over local HTTP
 * (ffmpeg opens the presigned URL itself, as in production), attached to a
 * lesson, and read END TO END: the real ffmpeg pass, the real pg-boss jobs
 * (taken from the queue table and run in-process — no worker in e2e), the
 * fake OpenRouter for speech and frames (test/fake-ai.js). Then:
 *  - chunks are 45–90 s-style windows with `{start_seconds, end_seconds}`,
 *    the speech, "[On screen at MM:SS · kind]" and "[Picture at MM:SS]";
 *    unchanged screen text once; the answer-key screen left out; the
 *    instruction-like screen flagged;
 *  - the status is honest; readiness says "minute of video";
 *  - usage is in the ledger as tutor_ingest_video for the content owner org;
 *    what left the server is media + fixed prompts only (no names, emails);
 *  - the same bytes on another lesson are read from the cache (no new calls);
 *  - a host that drops word timings → the pinned fallback model;
 *  - over the monthly allowance → 'unsupported' with a plain reason;
 *  - YouTube stays 'unsupported', telling the admin to upload the file.
 * Skipped when this machine has no ffmpeg.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';

import type { AppConfig } from '@/config/configuration';
import { REASONS } from '@/modules/ai-tutor/ingest/asset-plan';
import { TutorIngestQueue } from '@/modules/ai-tutor/ingest/tutor-ingest.queue';
import { TutorIngestService } from '@/modules/ai-tutor/ingest/tutor-ingest.service';
import { VIDEO_STATUS } from '@/modules/ai-tutor/ingest/video/tutor-video.service';
import { VIDEO_REASONS } from '@/modules/ai-tutor/ingest/video/video-chunks';
import { R2StorageService } from '@/modules/media/storage/r2-storage.service';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent } from './helpers';
import { assign, buildCourse } from './support/2';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeAi: { requests: () => Array<{ url: string; body: Record<string, any> }>; FAIL_FILE: string } = require('./fake-ai');

function findFfmpeg(): string | null {
  for (const candidate of [process.env.FFMPEG_PATH, 'ffmpeg', `${process.env.HOME}/.local/bin/ffmpeg`]) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ['-version'], { stdio: 'ignore' });
      return candidate;
    } catch { /* next */ }
  }
  return null;
}
const FF = findFfmpeg();
const maybe = FF ? describe : describe.skip;

type ChunkRow = { organization_id: number; asset_ref: string; content_type: string; locator: Record<string, unknown>; chunk_text: string; suspicious: boolean };
type SourceRow = { status: string; status_reason: string | null; chunk_count: number; quarantined_blocks: number; suspicious_blocks: number; content_hash: string | null };

const setTutor = (orgId: number, on: boolean) => dbQuery('UPDATE organizations SET ai_tutor_enabled = $2 WHERE id = $1', [orgId, on ? 1 : 0]);

maybe('AI tutor: reading a video without captions', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let ingest: TutorIngestService;
  let dir: string;
  let server: Server;
  let base: string;
  const bucket = new Map<string, Buffer>();
  /** Signed query strings ffmpeg was given, to check none is stored or logged. */
  const SIGNATURE = 'X-Amz-Signature=e2e-secret-signature';

  /** Four 10 s flat-colour slides over a tone (or `seconds` of one colour, silent). */
  const makeVideo = (name: string, colours: string[], opts: { tone?: boolean } = {}) => {
    const path = join(dir, name);
    const inputs = colours.map((c, i) => `color=c=${c}:s=320x180:d=10[v${i}]`).join(';');
    const graph = `${inputs};${colours.map((_, i) => `[v${i}]`).join('')}concat=n=${colours.length}:v=1:a=0`;
    const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', graph];
    if (opts.tone !== false) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${colours.length * 10}`, '-c:a', 'aac', '-shortest');
    args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', path);
    execFileSync(FF!, args);
    return readFileSync(path);
  };
  const put = (bytes: Buffer) => {
    const key = `lessons/incoming/${randomUUID()}.mp4`;
    bucket.set(key, bytes);
    return key;
  };

  /** Run every queued tutor-video job (as the worker would), until none is left. */
  const runVideoJobs = async () => {
    await app.get(TutorIngestQueue).drain();
    const ran: string[] = [];
    for (let round = 0; round < 50; round++) {
      const jobs = await dbQuery<{ id: string; name: string; data: { key: string; index?: number } }>(
        "SELECT id, name, data FROM pgboss.job WHERE name LIKE 'tutor-video-%' AND state = 'created' ORDER BY created_on LIMIT 1");
      if (!jobs.length) return ran;
      await dbQuery('DELETE FROM pgboss.job WHERE id = $1', [jobs[0].id]);
      ran.push(jobs[0].name);
      await ingest.runVideoJob(jobs[0].name, jobs[0].data);
      await app.get(TutorIngestQueue).drain();
    }
    throw new Error('tutor-video jobs did not settle');
  };

  const videoLesson = async (moduleId: number, key: string, title = 'Glove handling 101') =>
    (await adminA.post(`/api/admin/modules/${moduleId}/lessons`).send({ title, content_type: 'video', video_key: key }).expect(201)).body.lesson as { id: number };
  const sourceOf = async (ref: string) => (await dbQuery<SourceRow>('SELECT * FROM ai_content_sources WHERE asset_ref = $1', [ref]))[0];
  const chunksOf = (lessonId: number) => dbQuery<ChunkRow>('SELECT * FROM ai_content_chunks WHERE lesson_id = $1 ORDER BY id', [lessonId]);
  const ledger = () => dbQuery<{ n: number; orgs: number[] }>(
    "SELECT count(*)::int AS n, array_agg(DISTINCT organization_id) AS orgs FROM ai_usage_ledger WHERE feature = 'tutor_ingest_video'");
  const settleLedger = async (n: number) => {
    for (let i = 0; i < 40 && (await ledger())[0].n < n; i++) await new Promise((r) => setTimeout(r, 50));
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tutor-video-e2e-'));
    server = createServer((req, res) => {
      const key = decodeURIComponent((req.url ?? '').split('?')[0].slice(1));
      const b = bucket.get(key);
      if (!b) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('accept-ranges', 'bytes');
      res.setHeader('content-type', 'video/mp4');
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Number(range[2]) : b.length - 1;
        res.statusCode = 206;
        res.setHeader('content-range', `bytes ${start}-${end}/${b.length}`);
        res.setHeader('content-length', String(end - start + 1));
        res.end(b.subarray(start, end + 1));
        return;
      }
      res.setHeader('content-length', String(b.length));
      res.end(b);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    ingest = app.get(TutorIngestService);
    // Small parts so the 40 s video is read as two overlapping parts.
    const ai = app.get(ConfigService).get<AppConfig['ai']>('ai')!;
    Object.assign(ai.tutorVideo, { ffmpegPath: FF, partSeconds: 20, overlapSeconds: 5 });

    const r2 = app.get(R2StorageService, { strict: false });
    Object.defineProperty(r2, 'isConfigured', { get: () => true, configurable: true });
    jest.spyOn(r2, 'statObject').mockImplementation(async (key: string) => {
      const b = bucket.get(key);
      return b ? { size: b.length, contentType: 'video/mp4', etag: createHash('md5').update(b).digest('hex') } : null;
    });
    jest.spyOn(r2, 'presignDownload').mockImplementation(async (key: string) => `${base}/${encodeURIComponent(key)}?${SIGNATURE}`);
    jest.spyOn(r2, 'putObject').mockImplementation(async (key: string, body: Buffer) => {
      bucket.set(key, Buffer.from(body));
    });
    jest.spyOn(r2, 'getObjectStream').mockImplementation(async (key: string) => {
      const b = bucket.get(key);
      return b ? { stream: Readable.from([b]), contentType: null, contentLength: b.length, etag: null } : null;
    });
    jest.spyOn(r2, 'deletePrefix').mockImplementation(async (prefix: string) => {
      for (const k of [...bucket.keys()]) if (k.startsWith(prefix)) bucket.delete(k);
    });
    await dbQuery("DELETE FROM ai_usage_ledger WHERE feature = 'tutor_ingest_video'");
    await setTutor(fx.A.id, true);
  });
  afterAll(async () => {
    try { unlinkSync(fakeAi.FAIL_FILE); } catch { /* not there */ }
    await setTutor(fx.A.id, false);
    await app.get(TutorIngestQueue).drain();
    jest.restoreAllMocks();
    await app.close();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads speech and screen end to end: chunks, honest status, ledger, readiness, no PII sent, tutor cites it', async () => {
    const video = makeVideo('a.mp4', ['0x223366', '0x663322', '0x226633', '0x999999']);
    const key = put(video);
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await videoLesson(c.moduleId, key);
    const ref = `lesson:${lesson.id}:video`;
    expect((await sourceOf(ref)).status).toBe('queued');
    const before = fakeAi.requests().length;

    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('running');
    expect(await sourceOf(ref)).toEqual(expect.objectContaining({ status: 'running', status_reason: VIDEO_STATUS.reading }));
    const ran = await runVideoJobs();
    expect(ran).toEqual(['tutor-video-prepare', 'tutor-video-transcribe', 'tutor-video-transcribe', 'tutor-video-frames', 'tutor-video-assemble']);

    const src = await sourceOf(ref);
    expect(src).toEqual(expect.objectContaining({
      status: 'ready', quarantined_blocks: 1, suspicious_blocks: 1,
      status_reason: `${VIDEO_REASONS.readFromBoth} ${VIDEO_REASONS.leftOut(1)}`,
    }));
    const chunks = await chunksOf(lesson.id);
    expect(chunks.length).toBeGreaterThan(0);
    for (const ch of chunks) {
      expect(ch).toEqual(expect.objectContaining({ organization_id: fx.A.id, asset_ref: ref, content_type: 'video' }));
      expect(Object.keys(ch.locator).sort()).toEqual(['end_seconds', 'start_seconds']);
    }
    const all = chunks.map((ch) => ch.chunk_text).join('\n');
    expect(all).toContain('Always check your gloves before every shift.');
    // Keyframes at 0, 11, 21, 31 s; the fake describes them in that order.
    expect(all).toContain('[On screen at 00:00 · slide]\nGlove safety\nCheck gloves before every shift');
    expect(all).toContain('[Picture at 00:00]\nA pair of blue nitrile gloves on a bench.');
    expect(all).toContain('[On screen at 00:11 · slide]\nReport tears to the shift lead');
    expect(all.match(/Check gloves before every shift/g)).toHaveLength(1);
    expect(all).not.toContain('Q1: B');
    expect(chunks.filter((ch) => ch.suspicious).map((ch) => ch.chunk_text).join('\n')).toContain('[On screen at 00:31 · terminal]');

    // What left the server: audio and frames with fixed prompts, every call ZDR-only.
    const sent = fakeAi.requests().slice(before);
    const stt = sent.filter((r) => r.url.endsWith('/audio/transcriptions'));
    expect(stt.map((r) => r.body.model)).toEqual(['elevenlabs/scribe-v2', 'elevenlabs/scribe-v2']);
    for (const r of stt) {
      expect(r.body.provider).toEqual({ zdr: true, data_collection: 'deny', require_parameters: true });
      expect(r.body).not.toHaveProperty('language');
      expect(r.body).not.toHaveProperty('temperature');
    }
    const vision = sent.filter((r) => r.body.response_format?.json_schema?.name === 'frames');
    expect(vision).toHaveLength(1);
    expect(vision[0].body).toEqual(expect.objectContaining({ model: 'google/gemini-3.8-flash', reasoning: { effort: 'low' } }));
    expect(vision[0].body).not.toHaveProperty('temperature');
    const raw = JSON.stringify(sent);
    for (const s of [fx.A.admin.email, fx.A.admin.firstName, 'Glove handling 101', SIGNATURE, c.name]) expect(raw).not.toContain(s);

    // Charged once, to the content owner's org.
    await settleLedger(3);
    expect((await ledger())[0]).toEqual({ n: 3, orgs: [fx.A.id] });
    // Working files are gone; the presigned URL is stored nowhere.
    expect([...bucket.keys()].filter((k) => k.startsWith('ai-video/'))).toEqual([]);
    expect(JSON.stringify(await dbQuery('SELECT output FROM ai_asset_cache'))).not.toContain(SIGNATURE);

    const readiness = await adminA.get(`/api/admin/lessons/${lesson.id}/tutor-readiness`).expect(200);
    expect(readiness.body.sources).toEqual([expect.objectContaining({ asset_ref: ref, label: 'Video (speech and screen)', status: 'ready', readable_unit: 'minute' })]);
    expect(readiness.body.summary).toMatch(/^The tutor can read 1 minute of video · 1 left out \(answer key\) · 1 passage flagged/);

    // A learner's tutor can read it and cites a time.
    const person = await newPerson(adminA, fx.A);
    await assign(adminA, c.id, [person.id]);
    const me = await signIn(app, person);
    const [pub] = await dbQuery<{ public_id: string }>('SELECT public_id FROM lessons WHERE id = $1', [lesson.id]);
    const status = await me.get(`/api/learner/ai/tutor/lessons/${pub.public_id}/status`).expect(200);
    expect(status.body.can_read).toEqual([expect.objectContaining({ content_type: 'video', label: 'Video', status: 'ready', read_by: 'speech_screen' })]);
    const ask = await me.post('/api/learner/ai/tutor/messages').send({
      lesson_id: pub.public_id, course_id: c.publicId, page_context: 'learning', user_message: 'When do I check my gloves?',
    }).expect(200);
    expect(ask.body.grounded).toBe(true);
    expect(ask.body.citations[0]).toEqual(expect.objectContaining({ content_type: 'video', label: expect.stringMatching(/^00:\d\d$/) }));
    // The tutor was told how to quote screen text, and the excerpt carried the markers.
    const tutorCall = fakeAi.requests().reverse().find((r) => r.body.response_format?.json_schema?.name === 'tutor_answer')!;
    expect(tutorCall.body.messages[0].content).toContain('on screen at MM:SS');
  });

  it('the same bytes on another lesson are read from the cache: ready at once, no model call, no charge', async () => {
    const video = readFileSync(join(dir, 'a.mp4'));
    const key = put(video); // a different object key, same content
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await videoLesson(c.moduleId, key, 'Copy');
    const before = fakeAi.requests().length;
    const charged = (await ledger())[0].n;
    expect(await ingest.process({ assetRef: `lesson:${lesson.id}:video`, reason: 'e2e' })).toBe('ready');
    expect(await runVideoJobs()).toEqual([]);
    expect(fakeAi.requests().slice(before).filter((r) => !r.url.endsWith('/embeddings'))).toEqual([]);
    expect((await ledger())[0].n).toBe(charged);
    expect((await chunksOf(lesson.id)).length).toBeGreaterThan(0);
  });

  it('a host that returns text without word timings: retried, then the fallback pinned to DeepInfra', async () => {
    writeFileSync(fakeAi.FAIL_FILE, JSON.stringify({ models: ['elevenlabs/scribe-v2'] }));
    try {
      const key = put(makeVideo('b.mp4', ['0x112233']));
      const c = await buildCourse(adminA, { lessons: 0 });
      const lesson = await videoLesson(c.moduleId, key, 'Fallback');
      const before = fakeAi.requests().length;
      expect(await ingest.process({ assetRef: `lesson:${lesson.id}:video`, reason: 'e2e' })).toBe('running');
      await runVideoJobs();
      const stt = fakeAi.requests().slice(before).filter((r) => r.url.endsWith('/audio/transcriptions'));
      expect(stt.map((r) => [r.body.model, r.body.provider])).toEqual([
        ['elevenlabs/scribe-v2', { zdr: true, data_collection: 'deny', require_parameters: true }],
        ['elevenlabs/scribe-v2', { zdr: true, data_collection: 'deny', require_parameters: true }],
        ['qwen/qwen3-asr-1.7b', { only: ['deepinfra'], allow_fallbacks: false, zdr: true, data_collection: 'deny', require_parameters: true }],
      ]);
      expect((await sourceOf(`lesson:${lesson.id}:video`)).status).toBe('ready');
      expect((await chunksOf(lesson.id)).map((ch) => ch.chunk_text).join(' ')).toContain('Welcome to the glove safety lesson.');
    } finally {
      unlinkSync(fakeAi.FAIL_FILE);
    }
  });

  it('a silent video is read from its screen only (partial, plain reason)', async () => {
    const key = put(makeVideo('c.mp4', ['0x334455', '0x998877'], { tone: false }));
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await videoLesson(c.moduleId, key, 'Silent');
    const before = fakeAi.requests().length;
    expect(await ingest.process({ assetRef: `lesson:${lesson.id}:video`, reason: 'e2e' })).toBe('running');
    expect(await runVideoJobs()).toEqual(['tutor-video-prepare', 'tutor-video-frames', 'tutor-video-assemble']);
    expect(fakeAi.requests().slice(before).filter((r) => r.url.endsWith('/audio/transcriptions'))).toEqual([]);
    expect(await sourceOf(`lesson:${lesson.id}:video`)).toEqual(expect.objectContaining({ status: 'partial', status_reason: VIDEO_REASONS.noSoundTrack(2) }));
  });

  it("over the org's monthly allowance: unsupported with a plain reason; the nightly reconcile tries again", async () => {
    await dbQuery(
      "INSERT INTO ai_usage_ledger (organization_id, user_id, feature, model, input_tokens, output_tokens, cost_usd) VALUES ($1, NULL, 'tutor_ingest_video', 'x', 0, 0, 30)",
      [fx.A.id]);
    try {
      const key = put(makeVideo('d.mp4', ['0x445566']));
      const c = await buildCourse(adminA, { lessons: 0 });
      const lesson = await videoLesson(c.moduleId, key, 'Budget');
      const ref = `lesson:${lesson.id}:video`;
      expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('unsupported');
      expect(await sourceOf(ref)).toEqual(expect.objectContaining({ status: 'unsupported', status_reason: VIDEO_STATUS.budget(25) }));
      expect(await runVideoJobs()).toEqual([]);
      await ingest.reconcile();
      expect((await sourceOf(ref)).status).toBe('queued');
    } finally {
      await dbQuery("DELETE FROM ai_usage_ledger WHERE feature = 'tutor_ingest_video' AND cost_usd = 30");
    }
  });

  it('YouTube links stay unsupported and tell the admin to upload the file', async () => {
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = (await adminA.post(`/api/admin/modules/${c.moduleId}/lessons`).send({
      title: 'Hosted', content_type: 'video', content_url: 'https://www.youtube.com/watch?v=abc',
    }).expect(201)).body.lesson as { id: number };
    expect(await sourceOf(`lesson:${lesson.id}:link`)).toEqual(expect.objectContaining({ status: 'unsupported', status_reason: REASONS.externalVideo }));
  });
});
