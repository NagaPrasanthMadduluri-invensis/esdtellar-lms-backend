/**
 * AI tutor, pictures, scans and narration (docs-notes/INGEST-NOTES.md
 * "Pictures, scans and narration"). Through the real ingest path, the fake
 * OpenRouter (test/fake-ai.js answers the 'pictures' schema from an
 * `E2E-TEXT:` marker in the image bytes; drawn PDF pages read as a scanned
 * page) and an in-memory bucket:
 *  - an image lesson is read: one chunk with `{asset_id}`, an honest status,
 *    usage as tutor_ingest_vision, the prompt's "who a person is" rule, no
 *    names or emails sent, the same bytes read from the cache next time;
 *  - a scanned PDF page is drawn (pdf.js + @napi-rs/canvas) and read; the
 *    text page stays text;
 *  - an uploaded Storyline package: the picture-only slide is read from its
 *    picture and its MP3 narration is transcribed (real ffmpeg);
 *  - readiness counts what was read by pictures / transcription;
 *  - switched off (TUTOR_VISION_ENABLED unset): the image stays unsupported
 *    with a plain reason; reconcile reads it once switched on.
 * Skipped when this machine has no ffmpeg (narration needs it).
 */
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import AdmZip from 'adm-zip';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';

import type { AppConfig } from '@/config/configuration';
import { TutorIngestQueue } from '@/modules/ai-tutor/ingest/tutor-ingest.queue';
import { TutorIngestService } from '@/modules/ai-tutor/ingest/tutor-ingest.service';
import { VISION_STATUS } from '@/modules/ai-tutor/ingest/vision/vision.types';
import { R2StorageService } from '@/modules/media/storage/r2-storage.service';

import { createTestApp } from './app';
import { buildPdf, findFfmpeg, jpeg, pngHeader, tone } from './fixtures/media-files';
import { storylineFixture } from './fixtures/scorm-packages';
import { dbQuery, fixtures, signIn, type Agent } from './helpers';
import { buildCourse } from './support/2';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeAi: { requests: () => Array<{ url: string; body: Record<string, any> }> } = require('./fake-ai');

const FF = findFfmpeg();
const maybe = FF ? describe : describe.skip;

type ChunkRow = { organization_id: number; asset_ref: string; content_type: string; locator: Record<string, unknown>; chunk_text: string };
type SourceRow = { status: string; status_reason: string | null; chunk_count: number; quarantined_blocks: number; read_facts: Record<string, unknown> | null };

const setTutor = (orgId: number, on: boolean) => dbQuery('UPDATE organizations SET ai_tutor_enabled = $2 WHERE id = $1', [orgId, on ? 1 : 0]);
/** A picture big enough to be read, whose fake reading is `text`. */
const picture = (text: string, salt = 0) => Buffer.concat([pngHeader(1280, 720, salt), Buffer.from(`E2E-TEXT:${text}\0`, 'latin1')]);

maybe('AI tutor: pictures, scanned PDFs and narration', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let ingest: TutorIngestService;
  let ai: AppConfig['ai'];
  const bucket = new Map<string, Buffer>();

  const put = (bytes: Buffer, ext: string) => {
    const key = `lessons/documents/incoming/${randomUUID()}.${ext}`;
    bucket.set(key, bytes);
    return key;
  };
  /** A lesson whose file is `key` (as the lesson form saves an uploaded document). */
  const fileLesson = async (key: string, mime: string, name: string, title: string) => {
    const c = await buildCourse(adminA, { lessons: 1 });
    const id = c.lessonIds[0];
    await dbQuery(
      "UPDATE lessons SET title = $2, content_type = 'document', document_key = $3, document_mime = $4, document_name = $5, document_size_bytes = $6, body_html = NULL WHERE id = $1",
      [id, title, key, mime, name, bucket.get(key)!.length]);
    // The lesson was a link when built; its source goes with the type change (as a lesson save does).
    await dbQuery("DELETE FROM ai_content_sources WHERE lesson_id = $1 AND asset_ref <> $2", [id, `lesson:${id}:document`]);
    return { courseId: c.id, lessonId: id, ref: `lesson:${id}:document` };
  };
  const sourceOf = async (ref: string) => (await dbQuery<SourceRow>('SELECT * FROM ai_content_sources WHERE asset_ref = $1', [ref]))[0];
  const chunksOf = (lessonId: number) => dbQuery<ChunkRow>('SELECT * FROM ai_content_chunks WHERE lesson_id = $1 ORDER BY id', [lessonId]);
  const visionLedger = async () => (await dbQuery<{ n: number; orgs: number[] }>(
    "SELECT count(*)::int AS n, array_agg(DISTINCT organization_id) AS orgs FROM ai_usage_ledger WHERE feature = 'tutor_ingest_vision'"))[0];
  const settleLedger = async (n: number) => {
    for (let i = 0; i < 40 && (await visionLedger()).n < n; i++) await new Promise((r) => setTimeout(r, 50));
  };
  const pictureCalls = (from: number) => fakeAi.requests().slice(from).filter((r) => r.body?.response_format?.json_schema?.name === 'pictures');

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    ingest = app.get(TutorIngestService);
    ai = app.get(ConfigService).get<AppConfig['ai']>('ai')!;
    Object.assign(ai.tutorVideo, { ffmpegPath: FF });
    Object.assign(ai.tutorVision, { enabled: true });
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
    jest.spyOn(r2, 'statObject').mockImplementation(async (key: string) => {
      const b = bucket.get(key);
      return b ? { size: b.length, contentType: null, etag: createHash('md5').update(b).digest('hex') } : null;
    });
    jest.spyOn(r2, 'getObjectStream').mockImplementation(async (key: string) => {
      const b = bucket.get(key);
      return b ? { stream: Readable.from([b]), contentType: null, contentLength: b.length, etag: null } : null;
    });
    await dbQuery("DELETE FROM ai_usage_ledger WHERE feature = 'tutor_ingest_vision'");
    await setTutor(fx.A.id, true);
  });
  afterAll(async () => {
    Object.assign(ai.tutorVision, { enabled: false });
    await setTutor(fx.A.id, false);
    await app.get(TutorIngestQueue).drain();
    jest.restoreAllMocks();
    await app.close();
  });

  it('reads an image lesson: chunk, status, ledger, prompt rule, no PII sent, readiness, cache', async () => {
    const bytes = picture('Escalation flow\nReport, then call the shift lead');
    const { lessonId, ref } = await fileLesson(put(bytes, 'png'), 'image/png', 'flow.png', 'Escalation flow');
    const before = fakeAi.requests().length;

    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('ready');
    const chunks = await chunksOf(lessonId);
    expect(chunks).toEqual([expect.objectContaining({
      organization_id: fx.A.id, asset_ref: ref, content_type: 'image',
      locator: { asset_id: ref, image_caption: 'Escalation flow' },
    })]);
    expect(chunks[0].chunk_text).toContain('Report, then call the shift lead');
    expect(await sourceOf(ref)).toEqual(expect.objectContaining({
      status: 'ready', status_reason: VISION_STATUS.imageRead,
      read_facts: expect.objectContaining({ vision: 1, unread: 0, retry: null }),
    }));

    const calls = pictureCalls(before);
    expect(calls).toHaveLength(1);
    const system = calls[0].body.messages.find((m: { role: string }) => m.role === 'system').content as string;
    expect(system).toContain('Do not identify or describe who a person is');
    expect(calls[0].body.provider).toEqual(expect.objectContaining({ zdr: true }));
    const sent = JSON.stringify(calls[0].body);
    for (const pii of [fx.A.admin.email, 'Escalation flow</']) expect(sent).not.toContain(pii);
    await settleLedger(1);
    expect(await visionLedger()).toEqual({ n: 1, orgs: [fx.A.id] });

    const r = await adminA.get(`/api/admin/lessons/${lessonId}/tutor-readiness`).expect(200);
    expect(r.body.sources).toEqual([expect.objectContaining({
      asset_ref: ref, content_type: 'image', status: 'ready', readable_count: 1, readable_unit: 'picture',
      read_by_vision: 1, read_by_speech: 0, not_read: 0, not_read_reason: null, read_by: 'vision', vision_count: 1,
    })]);
    expect(r.body.summary).toBe('The tutor can read 1 picture · 1 read from pictures');

    // The same picture on another lesson: read from the cache, no new call.
    const again = await fileLesson(put(Buffer.from(bytes), 'png'), 'image/png', 'copy.png', 'Escalation flow again');
    const mark = fakeAi.requests().length;
    expect(await ingest.process({ assetRef: again.ref, reason: 'e2e' })).toBe('ready');
    expect(pictureCalls(mark)).toHaveLength(0);
  });

  it('a scanned PDF page is drawn and read; the text page stays text', async () => {
    const scan = jpeg(600, 800);
    if (!scan) return; // @napi-rs/canvas missing: covered by the unit spec's skip
    const pdf = Buffer.from(buildPdf([
      { pictures: [{ jpeg: scan, w: 600, h: 800, x: 0, y: 0, dw: 612, dh: 792 }] },
      [{ text: 'Gloves are changed between every task and after any tear in the material.', size: 11, y: 720 }],
    ]));
    const { lessonId, ref } = await fileLesson(put(pdf, 'pdf'), 'application/pdf', 'hygiene.pdf', 'Hygiene handbook');
    const before = fakeAi.requests().length;
    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('ready');
    expect(pictureCalls(before)).toHaveLength(1);
    const chunks = await chunksOf(lessonId);
    const text = chunks.map((c) => c.chunk_text).join('\n');
    expect(text).toContain('Wash hands for twenty seconds before every task.');
    expect(text).toContain('Gloves are changed between every task');
    expect(chunks.find((c) => c.chunk_text.includes('Wash hands'))?.locator).toEqual(expect.objectContaining({ page_number: 1 }));
    const src = await sourceOf(ref);
    expect(src.status_reason).toContain('1 page was read from its picture by the AI picture reader');
    expect(src.read_facts).toEqual(expect.objectContaining({ vision: 1, unread: 0 }));
  });

  it('SCORM: the picture-only slide is read from its picture and its MP3 narration is transcribed', async () => {
    const story = storylineFixture();
    const z = new AdmZip();
    for (const [name, text] of Object.entries(story.files)) z.addFile(name, Buffer.from(text, 'utf8'));
    z.addFile('story_content/team.jpg', picture('Morning stand-up\nOpen cases are reviewed at 9:00', 7));
    z.addFile('story_content/narration.mp3', tone(4)!);
    const up = await adminA.post('/api/admin/scorm/upload').field('title', 'Escalations with narration')
      .attach('scorm_package', z.toBuffer(), { filename: 'package.zip', contentType: 'application/zip' }).expect(201);
    const pkg = up.body.package as { id: number };
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = (await adminA.post(`/api/admin/modules/${c.moduleId}/lessons`).send({
      title: 'Escalations package', content_type: 'scorm', scorm_package_id: pkg.id, duration_minutes: 15,
    }).expect(201)).body.lesson as { id: number };
    const ref = `lesson:${lesson.id}:scorm`;
    await app.get(TutorIngestQueue).drain();
    const before = fakeAi.requests().length;
    const ledgerBefore = (await visionLedger()).n;

    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('ready');
    const sent = fakeAi.requests().slice(before);
    expect(pictureCalls(before)).toHaveLength(1);
    expect(sent.filter((r) => /\/audio\/transcriptions$/.test(r.url))).toHaveLength(1);
    const chunks = await chunksOf(lesson.id);
    const slide3 = chunks.filter((ch) => ch.locator.unit_index === 3);
    expect(slide3.length).toBeGreaterThan(0);
    expect(slide3[0].locator).toEqual(expect.objectContaining({ package_id: pkg.id, unit_kind: 'slide', unit_title: 'Our team at work', tool: 'storyline' }));
    const text3 = slide3.map((ch) => ch.chunk_text).join('\n');
    expect(text3).toContain('Open cases are reviewed at 9:00');
    expect(text3).toMatch(/Narration: \S+/);
    const all = chunks.map((ch) => ch.chunk_text).join('\n').toLowerCase();
    for (const s of story.forbidden) expect({ s, leaked: all.includes(s.toLowerCase()) }).toEqual({ s, leaked: false });

    const src = await sourceOf(ref);
    expect(src.status_reason).toContain('Read 3 of 3 slides (Storyline).');
    expect(src.status_reason).toContain('1 slide was read from its pictures by the AI picture reader.');
    expect(src.status_reason).toContain('Narration was transcribed for 1 slide.');
    expect(src.read_facts).toEqual(expect.objectContaining({ vision: 1, speech: 1, unread: 0 }));
    await settleLedger(ledgerBefore + 2);
    expect((await visionLedger()).n).toBe(ledgerBefore + 2);

    const r = await adminA.get(`/api/admin/lessons/${lesson.id}/tutor-readiness`).expect(200);
    expect(r.body.sources[0]).toEqual(expect.objectContaining({ read_by_vision: 1, read_by_speech: 1, readable_count: 3, readable_unit: 'slides' }));
    expect(r.body.summary).toContain('1 read from pictures · 1 with narration transcribed');
  });

  it('switched off: the image stays unsupported with a plain reason; reconcile reads it once switched on', async () => {
    Object.assign(ai.tutorVision, { enabled: false });
    try {
      const { lessonId, ref } = await fileLesson(put(picture('Fire exits\nUse the north stairs', 3), 'png'), 'image/png', 'exits.png', 'Fire exits');
      const before = fakeAi.requests().length;
      expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('unsupported');
      expect(pictureCalls(before)).toHaveLength(0);
      expect(await sourceOf(ref)).toEqual(expect.objectContaining({
        status: 'unsupported', status_reason: VISION_STATUS.switchedOff,
        read_facts: expect.objectContaining({ unread: 1, unreadWhy: 'off', retry: 'off' }),
      }));
      const r = await adminA.get(`/api/admin/lessons/${lessonId}/tutor-readiness`).expect(200);
      expect(r.body.sources[0]).toEqual(expect.objectContaining({ not_read: 1, not_read_reason: expect.stringMatching(/^Not read: /) }));
      expect(r.body.summary).toContain('1 picture or recording not read (switched off)');

      // Switched on: the nightly reconcile queues it again.
      Object.assign(ai.tutorVision, { enabled: true });
      await ingest.reconcile();
      expect((await sourceOf(ref)).status).toBe('queued');
      expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('ready');
      expect((await chunksOf(lessonId))[0].chunk_text).toContain('Use the north stairs');
    } finally {
      Object.assign(ai.tutorVision, { enabled: true });
    }
  });
});
