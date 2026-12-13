/**
 * AI tutor, script-data SCORM courses (reader s5): a custom player that keeps
 * the course as data in `content/*.js` and shows "Loading course…" is
 * uploaded through the real SCORM route (R2 replaced by an in-memory bucket),
 * attached to a lesson and read; then:
 *  - chunks carry module / screen / video / guide locators and no answer of
 *    the graded quiz or of practice screens;
 *  - the status is ready with the course-data reason; readiness counts screens;
 *  - a learner's tutor cites a screen;
 *  - a one-file package whose teaching sits in inline scripts is read too.
 */
import { Readable } from 'node:stream';

import AdmZip from 'adm-zip';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { R2StorageService } from '@/modules/media/storage/r2-storage.service';
import { TutorIngestQueue } from '@/modules/ai-tutor/ingest/tutor-ingest.queue';
import { TutorIngestService } from '@/modules/ai-tutor/ingest/tutor-ingest.service';
import { loadPdfJs } from '@/modules/ai-tutor/ingest/extractors/pdfjs-loader';

import { createTestApp } from './app';
import { inlineScriptFixture, scriptDataFixture } from './fixtures/scorm-packages';
import { dbQuery, fixtures, newPerson, signIn, type Agent } from './helpers';
import { assign, buildCourse } from './support/2';

type ChunkRow = { locator: Record<string, unknown>; heading: string | null; chunk_text: string };
type SourceRow = { status: string; status_reason: string | null; chunk_count: number; quarantined_blocks: number };

const setTutor = (orgId: number, on: boolean) =>
  dbQuery('UPDATE organizations SET ai_tutor_enabled = $2 WHERE id = $1', [orgId, on ? 1 : 0]);

const zip = (files: Record<string, string | Buffer>) => {
  const z = new AdmZip();
  for (const [name, body] of Object.entries(files)) z.addFile(name, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
  return z.toBuffer();
};

describe('AI tutor: script-data SCORM courses', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let ingest: TutorIngestService;
  const bucket = new Map<string, Buffer>();

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    ingest = app.get(TutorIngestService);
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
      const b = bucket.get(key);
      return b ? { stream: Readable.from([b]), contentType: null, contentLength: b.length, etag: null } : null;
    });
    await setTutor(fx.A.id, true);
  });
  afterAll(async () => {
    await setTutor(fx.A.id, false);
    await app.get(TutorIngestQueue).drain();
    jest.restoreAllMocks();
    await app.close();
  });

  const upload = async (files: Record<string, string | Buffer>, title: string) => {
    const r = await adminA.post('/api/admin/scorm/upload').field('title', title)
      .attach('scorm_package', zip(files), { filename: 'package.zip', contentType: 'application/zip' }).expect(201);
    return r.body.package as { id: number };
  };
  const scormLesson = async (moduleId: number, packageId: number, title: string) =>
    (await adminA.post(`/api/admin/modules/${moduleId}/lessons`).send({
      title, content_type: 'scorm', scorm_package_id: packageId, duration_minutes: 15,
    }).expect(201)).body.lesson as { id: number };
  const chunksOf = (lessonId: number) => dbQuery<ChunkRow>('SELECT * FROM ai_content_chunks WHERE lesson_id = $1 ORDER BY id', [lessonId]);
  const sourceOf = async (ref: string) => (await dbQuery<SourceRow>('SELECT * FROM ai_content_sources WHERE asset_ref = $1', [ref]))[0];

  it('upload → ingest → chunks → readiness → a tutor answer citing a screen', async () => {
    const course = scriptDataFixture();
    const pkg = await upload(course.files, 'Meeting Manners');
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, pkg.id, 'Meeting Manners');
    const ref = `lesson:${lesson.id}:scorm`;
    await app.get(TutorIngestQueue).drain();

    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('ready');
    const pdf = !!loadPdfJs();
    const src = await sourceOf(ref);
    expect(src).toEqual(expect.objectContaining({
      status: 'ready', quarantined_blocks: 6,
      status_reason: `Read 2 modules, 7 screens, 2 video scripts${pdf ? ', 1 caption file and 1 guide (PDF)' : ' and 1 caption file'} (course data). `
        + 'Left out the final assessment (3 questions) and practice answers.',
    }));

    const chunks = await chunksOf(lesson.id);
    const all = chunks.map((ch) => `${ch.heading}\n${ch.chunk_text}`).join('\n').toLowerCase();
    for (const s of course.forbidden) expect({ s, leaked: all.includes(s.toLowerCase()) }).toEqual({ s, leaked: false });
    const kinds = new Set(chunks.map((ch) => ch.locator.unit_kind));
    expect([...kinds].sort()).toEqual(pdf ? ['guide', 'module', 'screen', 'video'] : ['module', 'screen', 'video']);
    for (const ch of chunks) expect(ch.locator).toEqual(expect.objectContaining({ package_id: pkg.id, sco_id: 'ITEM-1', tool: 'script-data' }));
    expect(chunks.find((ch) => ch.chunk_text.includes('Two people are five minutes late'))!.locator)
      .toEqual(expect.objectContaining({ unit_kind: 'screen', unit_index: 4, unit_title: 'Late starters' }));
    expect(chunks.some((ch) => ch.locator.unit_title === 'Welcome to Meeting Manners' && ch.locator.media_start_seconds === 50)).toBe(true);

    const r = await adminA.get(`/api/admin/lessons/${lesson.id}/tutor-readiness`).expect(200);
    expect(r.body.sources).toEqual([expect.objectContaining({
      asset_ref: ref, content_type: 'scorm', label: 'SCORM package', status: 'ready', readable_count: 7, readable_unit: 'screens', quarantined_blocks: 6,
    })]);

    const person = await newPerson(adminA, fx.A);
    await assign(adminA, c.id, [person.id]);
    const me = await signIn(app, person);
    const [pub] = await dbQuery<{ public_id: string }>('SELECT public_id FROM lessons WHERE id = $1', [lesson.id]);
    const ask = await me.post('/api/learner/ai/tutor/messages').send({
      lesson_id: pub.public_id, course_id: c.publicId, page_context: 'learning',
      user_message: 'Two people are five minutes late to my meeting. What do I do?',
    }).expect(200);
    expect(ask.body.grounded).toBe(true);
    expect(ask.body.citations[0]).toEqual(expect.objectContaining({
      content_type: 'scorm', label: expect.stringMatching(/^Screen \d+: /),
      locator_json: expect.objectContaining({ unit_kind: 'screen', tool: 'script-data' }),
    }));
  });

  it('a one-file package: inline-script data is read into its page and is ready', async () => {
    const one = inlineScriptFixture();
    const pkg = await upload(one.files, 'Speaking up');
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, pkg.id, 'Speaking up');
    const ref = `lesson:${lesson.id}:scorm`;
    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('ready');
    expect((await sourceOf(ref)).status_reason).toBe('Read 1 page (course data). Left out practice answers.');
    const text = (await chunksOf(lesson.id)).map((ch) => ch.chunk_text).join('\n');
    expect(text).toContain('Staying silent felt easier');
    for (const s of one.forbidden) expect(text).not.toContain(s);
  });
});
