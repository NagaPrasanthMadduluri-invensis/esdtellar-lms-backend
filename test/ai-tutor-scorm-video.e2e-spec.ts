/**
 * AI tutor, videos inside SCORM packages (docs-notes/INGEST-NOTES.md "Videos
 * inside packages"). A short scenario video (four flat-colour "slides" over a
 * tone, made with ffmpeg's lavfi) is wrapped in a minimal SCORM 1.2 package,
 * uploaded through the real SCORM upload route (the real R2 driver unzips it
 * into an in-memory bucket served over local HTTP, so ffmpeg opens a
 * presigned link to the package object as in production), attached to a
 * lesson and read END TO END: the package reader finds the video, the real
 * video jobs read it (fake OpenRouter: test/fake-ai.js), and then
 *  - chunks carry the SCORM locator plus `media_start_seconds` /
 *    `media_end_seconds`; the package is 'ready'; readiness and the learner
 *    status say how it was read; a learner's tutor cites "Video at MM:SS in …";
 *  - nothing personal or naming the course left the server;
 *  - the same file in a second package is read from the cache (charged once);
 *  - a package with a sidecar .vtt is read from it (no transcription);
 *  - over the monthly allowance, or with video reading switched off, the
 *    package stays partial with a plain reason, and the nightly reconcile
 *    queues it again (allowance) / once switched on.
 * Skipped when this machine has no ffmpeg.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import AdmZip from 'adm-zip';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';

import type { AppConfig } from '@/config/configuration';
import { TutorIngestQueue } from '@/modules/ai-tutor/ingest/tutor-ingest.queue';
import { TutorIngestService } from '@/modules/ai-tutor/ingest/tutor-ingest.service';
import { VIDEO_STATUS } from '@/modules/ai-tutor/ingest/video/tutor-video.service';
import { R2StorageService } from '@/modules/media/storage/r2-storage.service';

import { createTestApp } from './app';
import { videoPackageFixture } from './fixtures/scorm-packages';
import { dbQuery, fixtures, newPerson, signIn, type Agent } from './helpers';
import { assign, buildCourse } from './support/2';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeAi: { requests: () => Array<{ url: string; body: Record<string, any> }> } = require('./fake-ai');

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

type ChunkRow = { organization_id: number; asset_ref: string; content_type: string; locator: Record<string, unknown>; heading: string | null; chunk_text: string };
type SourceRow = { status: string; status_reason: string | null; chunk_count: number; content_hash: string | null; read_facts: Record<string, unknown> | null };

const setTutor = (orgId: number, on: boolean) => dbQuery('UPDATE organizations SET ai_tutor_enabled = $2 WHERE id = $1', [orgId, on ? 1 : 0]);

maybe('AI tutor: videos inside SCORM packages', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let ingest: TutorIngestService;
  let videoCfg: AppConfig['ai']['tutorVideo'];
  let dir: string;
  let server: Server;
  let base: string;
  const bucket = new Map<string, Buffer>();
  const SIGNATURE = 'X-Amz-Signature=e2e-secret-signature';
  /** Every key ffmpeg was given a link to. */
  const presigned: string[] = [];

  const makeVideo = (name: string, colours: string[]) => {
    const path = join(dir, name);
    const inputs = colours.map((c, i) => `color=c=${c}:s=320x180:d=10[v${i}]`).join(';');
    const graph = `${inputs};${colours.map((_, i) => `[v${i}]`).join('')}concat=n=${colours.length}:v=1:a=0`;
    execFileSync(FF!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', graph, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${colours.length * 10}`,
      '-c:a', 'aac', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path]);
    return readFileSync(path);
  };
  const zip = (files: Record<string, string | Buffer>) => {
    const z = new AdmZip();
    for (const [name, body] of Object.entries(files)) z.addFile(name, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
    return z.toBuffer();
  };
  const upload = async (files: Record<string, string | Buffer>, title: string) => {
    const r = await adminA.post('/api/admin/scorm/upload').field('title', title)
      .attach('scorm_package', zip(files), { filename: 'package.zip', contentType: 'application/zip' }).expect(201);
    return r.body.package as { id: number };
  };
  const prefixOf = async (packageId: number) =>
    (await dbQuery<{ storage_prefix: string }>('SELECT storage_prefix FROM scorm_packages WHERE id = $1', [packageId]))[0].storage_prefix;
  const scormLesson = async (moduleId: number, packageId: number, title: string) =>
    (await adminA.post(`/api/admin/modules/${moduleId}/lessons`).send({
      title, content_type: 'scorm', scorm_package_id: packageId, duration_minutes: 5,
    }).expect(201)).body.lesson as { id: number };
  const sourceOf = async (ref: string) => (await dbQuery<SourceRow>('SELECT * FROM ai_content_sources WHERE asset_ref = $1', [ref]))[0];
  const chunksOf = (lessonId: number) => dbQuery<ChunkRow>('SELECT * FROM ai_content_chunks WHERE lesson_id = $1 ORDER BY id', [lessonId]);
  const ledger = async () => (await dbQuery<{ n: number; orgs: number[] | null }>(
    "SELECT count(*)::int AS n, array_agg(DISTINCT organization_id) AS orgs FROM ai_usage_ledger WHERE feature = 'tutor_ingest_video'"))[0];
  const settleLedger = async (n: number) => {
    for (let i = 0; i < 40 && (await ledger()).n < n; i++) await new Promise((r) => setTimeout(r, 50));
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

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tutor-scorm-video-e2e-'));
    server = createServer((req, res) => {
      const key = decodeURIComponent((req.url ?? '').split('?')[0].slice(1));
      const b = bucket.get(key);
      if (!b) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('accept-ranges', 'bytes');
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
    videoCfg = app.get(ConfigService).get<AppConfig['ai']>('ai')!.tutorVideo;
    Object.assign(videoCfg, { ffmpegPath: FF, partSeconds: 20, overlapSeconds: 5 });

    const r2 = app.get(R2StorageService, { strict: false });
    Object.defineProperty(r2, 'isConfigured', { get: () => true, configurable: true });
    jest.spyOn(r2, 'requireConfigured').mockImplementation(() => undefined);
    jest.spyOn(r2, 'putObject').mockImplementation(async (key: string, body: Buffer | Uint8Array | string) => {
      bucket.set(key, Buffer.from(body as Buffer));
    });
    jest.spyOn(r2, 'listPrefix').mockImplementation(async (prefix: string) => [...bucket.keys()].filter((k) => k.startsWith(prefix)));
    jest.spyOn(r2, 'deletePrefix').mockImplementation(async (prefix: string) => {
      for (const k of [...bucket.keys()]) if (k.startsWith(prefix)) bucket.delete(k);
    });
    jest.spyOn(r2, 'getObjectStream').mockImplementation(async (key: string) => {
      // The package's video is never downloaded by the server itself: only ffmpeg opens it.
      if (/\.mp4$/.test(key)) throw new Error(`the server read a package video into memory: ${key}`);
      const b = bucket.get(key);
      return b ? { stream: Readable.from([b]), contentType: null, contentLength: b.length, etag: null } : null;
    });
    // A single-part PUT's ETag is the MD5 of its bytes (as R2 gives it).
    jest.spyOn(r2, 'statObject').mockImplementation(async (key: string) => {
      const b = bucket.get(key);
      return b ? { size: b.length, contentType: 'video/mp4', etag: createHash('md5').update(b).digest('hex') } : null;
    });
    jest.spyOn(r2, 'presignDownload').mockImplementation(async (key: string) => {
      presigned.push(key);
      return `${base}/${encodeURIComponent(key)}?${SIGNATURE}`;
    });
    await dbQuery("DELETE FROM ai_usage_ledger WHERE feature = 'tutor_ingest_video'");
    await setTutor(fx.A.id, true);
  });
  afterAll(async () => {
    Object.assign(videoCfg, { enabled: true });
    await setTutor(fx.A.id, false);
    await app.get(TutorIngestQueue).drain();
    jest.restoreAllMocks();
    await app.close();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it('upload → ingest → chunks with SCORM + time locators → ready → readiness → a tutor answer citing "Video at MM:SS in …"', async () => {
    const video = makeVideo('scenario.mp4', ['0x203040', '0x604020', '0x206040', '0x909090']);
    const pkg = await upload(videoPackageFixture({ video }).files, 'Handling a complaint');
    const prefix = await prefixOf(pkg.id);
    expect(bucket.get(`${prefix}media/scenario.mp4`)?.equals(video)).toBe(true);
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, pkg.id, 'Complaints scenario');
    const ref = `lesson:${lesson.id}:scorm`;
    const before = fakeAi.requests().length;

    // While the video is read: the same wording as a plain video lesson.
    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('running');
    expect(await sourceOf(ref)).toEqual(expect.objectContaining({ status: 'running', status_reason: VIDEO_STATUS.reading }));
    expect(await runVideoJobs()).toEqual(['tutor-video-prepare', 'tutor-video-transcribe', 'tutor-video-transcribe', 'tutor-video-frames', 'tutor-video-assemble']);
    // ffmpeg was given a link to the package object itself.
    expect(presigned).toContain(`${prefix}media/scenario.mp4`);

    const src = await sourceOf(ref);
    expect(src).toEqual(expect.objectContaining({
      status: 'ready',
      status_reason: "Read 1 of 1 page (video package). Read the package's video from its speech and screen (no captions needed). "
        + 'Left out 1 screen that looks like an answer key, solutions, rubric or instructor notes.',
    }));
    expect(src.read_facts).toEqual(expect.objectContaining({ videos: 1, unread: 0, retry: null }));
    const chunks = await chunksOf(lesson.id);
    const videoChunks = chunks.filter((ch) => 'media_start_seconds' in ch.locator);
    expect(videoChunks.length).toBeGreaterThan(0);
    for (const ch of chunks) expect(ch).toEqual(expect.objectContaining({ organization_id: fx.A.id, asset_ref: ref, content_type: 'scorm' }));
    for (const ch of videoChunks) {
      expect(ch.locator).toEqual({
        package_id: pkg.id, sco_id: 'ITEM-1', sco_title: 'Handling a complaint', unit_kind: 'page', unit_index: 1,
        unit_title: 'Handling a complaint', tool: 'video', tool_ref: null,
        media_start_seconds: expect.any(Number), media_end_seconds: expect.any(Number),
      });
      expect(ch.locator.media_end_seconds as number).toBeGreaterThan(ch.locator.media_start_seconds as number);
      expect(ch.heading).toBe('Handling a complaint');
    }
    const all = videoChunks.map((ch) => ch.chunk_text).join('\n');
    expect(all).toContain('Always check your gloves before every shift.');
    expect(all).toContain('[On screen at 00:00 · slide]\nGlove safety');
    expect(all).not.toContain('Q1: B');

    // What left the server: audio and frames with fixed prompts — no names, no link.
    const sent = fakeAi.requests().slice(before);
    expect(sent.filter((r) => r.url.endsWith('/audio/transcriptions'))).toHaveLength(2);
    const raw = JSON.stringify(sent.filter((r) => !r.url.endsWith('/embeddings')));
    for (const s of [fx.A.admin.email, fx.A.admin.firstName, 'Handling a complaint', 'Complaints scenario', c.name, SIGNATURE, prefix]) {
      expect({ s, sent: raw.includes(s) }).toEqual({ s, sent: false });
    }
    await settleLedger(3);
    expect(await ledger()).toEqual({ n: 3, orgs: [fx.A.id] });
    expect([...bucket.keys()].filter((k) => k.startsWith('ai-video/'))).toEqual([]);

    const readiness = await adminA.get(`/api/admin/lessons/${lesson.id}/tutor-readiness`).expect(200);
    expect(readiness.body.sources).toEqual([expect.objectContaining({ asset_ref: ref, label: 'SCORM package', status: 'ready', read_by: 'speech_screen' })]);
    expect(readiness.body.summary).toContain('1 video inside packages read');

    const person = await newPerson(adminA, fx.A);
    await assign(adminA, c.id, [person.id]);
    const me = await signIn(app, person);
    const [pub] = await dbQuery<{ public_id: string }>('SELECT public_id FROM lessons WHERE id = $1', [lesson.id]);
    const status = await me.get(`/api/learner/ai/tutor/lessons/${pub.public_id}/status`).expect(200);
    expect(status.body.can_read).toEqual([expect.objectContaining({ content_type: 'scorm', status: 'ready', read_by: 'speech_screen' })]);
    const ask = await me.post('/api/learner/ai/tutor/messages').send({
      lesson_id: pub.public_id, course_id: c.publicId, page_context: 'learning', user_message: 'When do I check my gloves before every shift?',
    }).expect(200);
    expect(ask.body.grounded).toBe(true);
    expect(ask.body.citations[0]).toEqual(expect.objectContaining({
      content_type: 'scorm', label: expect.stringMatching(/^Video at 00:\d\d in Handling a complaint$/),
    }));
  });

  it('the same video file in another package is read from the cache: ready at once, no model call, no new charge', async () => {
    const video = readFileSync(join(dir, 'scenario.mp4'));
    const pkg = await upload(videoPackageFixture({ video }).files, 'Handling a complaint (copy)');
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, pkg.id, 'Copy');
    const before = fakeAi.requests().length;
    const charged = (await ledger()).n;
    expect(await ingest.process({ assetRef: `lesson:${lesson.id}:scorm`, reason: 'e2e' })).toBe('ready');
    expect(await runVideoJobs()).toEqual([]);
    expect(fakeAi.requests().slice(before).filter((r) => !r.url.endsWith('/embeddings'))).toEqual([]);
    expect((await ledger()).n).toBe(charged);
    expect((await chunksOf(lesson.id)).some((ch) => 'media_start_seconds' in ch.locator)).toBe(true);
  });

  it('a sidecar .vtt in the package is read instead of transcribing', async () => {
    const video = makeVideo('sidecar.mp4', ['0x101010']);
    const pkg = await upload(videoPackageFixture({ video, sidecar: true }).files, 'Captioned scenario');
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, pkg.id, 'Captioned');
    const ref = `lesson:${lesson.id}:scorm`;
    const before = fakeAi.requests().length;
    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('ready');
    expect(await runVideoJobs()).toEqual([]);
    expect(fakeAi.requests().slice(before).filter((r) => !r.url.endsWith('/embeddings'))).toEqual([]);
    expect((await sourceOf(ref)).status_reason).toBe("Read 1 of 1 page (video package). Read the package's video from its caption file in the package.");
    const cues = (await chunksOf(lesson.id)).filter((ch) => 'media_start_seconds' in ch.locator);
    expect(cues.map((ch) => ch.chunk_text).join(' ')).toContain('Then offer a replacement within two working days.');
    expect(cues[0].locator).toEqual(expect.objectContaining({ media_start_seconds: 1, media_end_seconds: 19, tool: 'video' }));
  });

  it('over the monthly allowance: partial with a plain reason, then queued again by the nightly reconcile', async () => {
    await dbQuery(
      "INSERT INTO ai_usage_ledger (organization_id, user_id, feature, model, input_tokens, output_tokens, cost_usd) VALUES ($1, NULL, 'tutor_ingest_video', 'x', 0, 0, 30)",
      [fx.A.id]);
    try {
      const pkg = await upload(videoPackageFixture({ video: makeVideo('budget.mp4', ['0x445566']) }).files, 'Budget scenario');
      const c = await buildCourse(adminA, { lessons: 0 });
      const lesson = await scormLesson(c.moduleId, pkg.id, 'Budget');
      const ref = `lesson:${lesson.id}:scorm`;
      expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('partial');
      expect(await sourceOf(ref)).toEqual(expect.objectContaining({
        status: 'partial',
        status_reason: "Read 1 of 1 page (video package). The package's video wasn't read: your organization's monthly allowance for reading videos is used up; it is read next month.",
        read_facts: expect.objectContaining({ retry: 'budget', unreadWhy: 'budget' }),
      }));
      expect(await runVideoJobs()).toEqual([]);
      await ingest.reconcile();
      expect((await sourceOf(ref)).status).toBe('queued');
    } finally {
      await dbQuery("DELETE FROM ai_usage_ledger WHERE feature = 'tutor_ingest_video' AND cost_usd = 30");
    }
  });

  it('video reading switched off: partial with a plain reason, nothing spent; read again once switched on', async () => {
    Object.assign(videoCfg, { enabled: false });
    try {
      const pkg = await upload(videoPackageFixture({ video: makeVideo('off.mp4', ['0x556677']) }).files, 'Off scenario');
      const c = await buildCourse(adminA, { lessons: 0 });
      const lesson = await scormLesson(c.moduleId, pkg.id, 'Off');
      const ref = `lesson:${lesson.id}:scorm`;
      const before = fakeAi.requests().length;
      expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('partial');
      expect(await sourceOf(ref)).toEqual(expect.objectContaining({
        status_reason: "Read 1 of 1 page (video package). The package's video wasn't read: reading videos is switched off on this server.",
        read_facts: expect.objectContaining({ retry: 'video_off' }),
      }));
      expect(fakeAi.requests().slice(before).filter((r) => !r.url.endsWith('/embeddings'))).toEqual([]);
      await ingest.reconcile();
      expect((await sourceOf(ref)).status).toBe('partial'); // still off: not re-read every night
      Object.assign(videoCfg, { enabled: true });
      await ingest.reconcile();
      expect((await sourceOf(ref)).status).toBe('queued');
    } finally {
      Object.assign(videoCfg, { enabled: true });
    }
  });
});
