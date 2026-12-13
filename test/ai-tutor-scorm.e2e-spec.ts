/**
 * AI tutor, SCORM / xAPI package reading (v2 docs/ai-tutor/08): a hand-made
 * Storyline package is uploaded through the real SCORM upload route and
 * unzipped by the real R2 driver into an in-memory bucket (no R2 in tests:
 * the R2 client's five calls are replaced, nothing else), attached to a
 * lesson, read by the ingestion service, and then:
 *  - chunks carry the package locator and no quiz answer;
 *  - the status reason is honest; admins see it in tutor readiness;
 *  - a learner's tutor cites "Slide 2: Escalation steps" with the unit in the
 *    citation JSON (the v2 side opens the package and names the slide);
 *  - a second lesson using the package is served from the read cache;
 *  - changing the lesson's package re-queues it; a hosted-course launcher is
 *    'unsupported'; the nightly reconcile drops cached reads of deleted packages.
 */
import { Readable } from 'node:stream';

import AdmZip from 'adm-zip';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { R2StorageService } from '@/modules/media/storage/r2-storage.service';
import { TutorIngestQueue } from '@/modules/ai-tutor/ingest/tutor-ingest.queue';
import { SCORM_CACHE_EXTRACTOR, TutorIngestService } from '@/modules/ai-tutor/ingest/tutor-ingest.service';

import { createTestApp } from './app';
import { launcherFixture, riseFixture, storylineFixture, type FixturePackage } from './fixtures/scorm-packages';
import { dbQuery, fixtures, newPerson, signIn, type Agent } from './helpers';
import { assign, buildCourse } from './support/2';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeAi: { requests: () => Array<{ url: string; body: Record<string, any> }> } = require('./fake-ai');

type ChunkRow = { organization_id: number; course_id: number; lesson_id: number; asset_ref: string; content_type: string; locator: Record<string, unknown>; heading: string | null; chunk_text: string };
type SourceRow = { status: string; status_reason: string | null; chunk_count: number; quarantined_blocks: number; content_hash: string | null };

const setTutor = (orgId: number, on: boolean) =>
  dbQuery('UPDATE organizations SET ai_tutor_enabled = $2 WHERE id = $1', [orgId, on ? 1 : 0]);

const zip = (fx: FixturePackage) => {
  const z = new AdmZip();
  for (const [name, text] of Object.entries(fx.files)) z.addFile(name, Buffer.from(text, 'utf8'));
  return z.toBuffer();
};

describe('AI tutor: SCORM package reading', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let ingest: TutorIngestService;
  /** The in-memory bucket. */
  const bucket = new Map<string, Buffer>();
  let gets = 0;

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
      gets++;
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

  const upload = async (pkg: FixturePackage, title: string) => {
    const r = await adminA.post('/api/admin/scorm/upload').field('title', title)
      .attach('scorm_package', zip(pkg), { filename: 'package.zip', contentType: 'application/zip' }).expect(201);
    return r.body.package as { id: number; storage_prefix?: string; storagePrefix?: string };
  };
  const prefixOf = async (packageId: number) =>
    (await dbQuery<{ storage_prefix: string }>('SELECT storage_prefix FROM scorm_packages WHERE id = $1', [packageId]))[0].storage_prefix;
  const scormLesson = async (moduleId: number, packageId: number, title = 'Escalations package') =>
    (await adminA.post(`/api/admin/modules/${moduleId}/lessons`).send({
      title, content_type: 'scorm', scorm_package_id: packageId, duration_minutes: 15,
    }).expect(201)).body.lesson as { id: number };
  const chunksOf = (lessonId: number) =>
    dbQuery<ChunkRow>('SELECT * FROM ai_content_chunks WHERE lesson_id = $1 ORDER BY id', [lessonId]);
  const sourceOf = async (ref: string) => (await dbQuery<SourceRow>('SELECT * FROM ai_content_sources WHERE asset_ref = $1', [ref]))[0];

  it('reads an uploaded Storyline package: slide locators, no quiz answers, an honest status, readiness', async () => {
    const story = storylineFixture();
    const pkg = await upload(story, 'Customer escalations');
    const prefix = await prefixOf(pkg.id);
    expect(prefix).toBe(`tenants/${fx.A.id}/scorm/${prefix.split('/')[3]}/`);
    expect(bucket.has(`${prefix}html5/data/js/data.js`)).toBe(true);

    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, pkg.id);
    const ref = `lesson:${lesson.id}:scorm`;
    // The lesson save queued a real job for the package.
    expect((await sourceOf(ref))?.status).toBe('queued');
    await app.get(TutorIngestQueue).drain();
    const jobs = await dbQuery<{ n: number }>("SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'tutor-ingest' AND singleton_key = $1", [ref]);
    expect(jobs[0].n).toBe(1);

    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('partial');
    const chunks = await chunksOf(lesson.id);
    expect(chunks.length).toBe(2);
    for (const ch of chunks) {
      expect(ch).toEqual(expect.objectContaining({ organization_id: fx.A.id, course_id: c.id, asset_ref: ref, content_type: 'scorm' }));
    }
    expect(chunks.map((ch) => ch.locator)).toEqual([
      { package_id: pkg.id, sco_id: 'ITEM-1', sco_title: 'Customer escalations', unit_kind: 'slide', unit_index: 1, unit_title: 'Welcome', tool: 'storyline', tool_ref: '5a1' },
      { package_id: pkg.id, sco_id: 'ITEM-1', sco_title: 'Customer escalations', unit_kind: 'slide', unit_index: 2, unit_title: 'Escalation steps', tool: 'storyline', tool_ref: '5a2' },
    ]);
    const all = chunks.map((ch) => `${ch.heading}\n${ch.chunk_text}`).join('\n').toLowerCase();
    for (const s of story.forbidden) expect({ s, leaked: all.includes(s.toLowerCase()) }).toEqual({ s, leaked: false });

    const src = await sourceOf(ref);
    expect(src).toEqual(expect.objectContaining({
      status: 'partial', chunk_count: 2, quarantined_blocks: 3,
      // TUTOR_VISION_ENABLED is unset in e2e: the picture slide and its narration say why they weren't read.
      status_reason: 'Read 2 of 3 slides (Storyline). 1 slide has no text the tutor can read (pictures, video or narration only); '
        + "its pictures and 1 narration file weren't read: reading pictures and narration is switched off on this server. "
        + 'Left out 2 quiz questions and 1 other quiz part (quiz pages, forms or results slides).',
    }));
    expect(src.content_hash).toMatch(/^[0-9a-f]{64}$/);

    const r = await adminA.get(`/api/admin/lessons/${lesson.id}/tutor-readiness`).expect(200);
    expect(r.body.sources).toEqual([expect.objectContaining({
      asset_ref: ref, content_type: 'scorm', label: 'SCORM package', status: 'partial',
      readable_count: 2, readable_unit: 'slides', quarantined_blocks: 3,
    })]);
    expect(r.body.summary).toBe('The tutor can read 2 slides · 3 left out (quiz) · 1 item read in part · 2 pictures or recordings not read (switched off)');

    // A learner's tutor cites the slide by name, with the unit in the citation JSON.
    const person = await newPerson(adminA, fx.A);
    await assign(adminA, c.id, [person.id]);
    const me = await signIn(app, person);
    const [pub] = await dbQuery<{ public_id: string }>('SELECT public_id FROM lessons WHERE id = $1', [lesson.id]);
    const status = await me.get(`/api/learner/ai/tutor/lessons/${pub.public_id}/status`).expect(200);
    expect(status.body.can_read).toEqual([{
      content_type: 'scorm', label: 'Course package', status: 'partial', status_reason: src.status_reason, read_by: 'text',
    }]);
    const ask = await me.post('/api/learner/ai/tutor/messages').send({
      lesson_id: pub.public_id, course_id: c.publicId, page_context: 'learning', user_message: 'When do I call the shift lead?',
    }).expect(200);
    expect(ask.body.grounded).toBe(true);
    expect(ask.body.citations[0]).toEqual(expect.objectContaining({
      content_type: 'scorm', label: 'Slide 2: Escalation steps',
      locator_json: expect.objectContaining({ unit_kind: 'slide', unit_index: 2, unit_title: 'Escalation steps', sco_id: 'ITEM-1' }),
    }));

    // The SCORM place (the runtime's bookmark and the open SCO) is accepted and
    // puts that slide first; the model is told "Slide 1 of the course package".
    const before = fakeAi.requests().length;
    const placed = await me.post('/api/learner/ai/tutor/messages').send({
      lesson_id: pub.public_id, course_id: c.publicId, page_context: 'learning', user_message: 'What does this slide say?',
      active_locator: { scorm_slide: 'slide_1\u0007', sco_id: 'ITEM-1' },
    }).expect(200);
    expect(placed.body.citations[0]).toEqual(expect.objectContaining({ label: 'Slide 1: Welcome' }));
    const prompt = fakeAi.requests().slice(before).find((x) => x.body?.response_format?.json_schema?.name === 'tutor_answer');
    const user = prompt!.body.messages.find((m: { role: string }) => m.role === 'user').content as string;
    expect(user).toContain('Slide 1 of the course package');
    expect(user).not.toContain('slide_1');
    await me.post('/api/learner/ai/tutor/messages').send({
      lesson_id: pub.public_id, course_id: c.publicId, page_context: 'learning', user_message: 'Hi',
      active_locator: { sco_id: 'bad id <x>' },
    }).expect(400);
  });

  it('while a package is still being read, the learner status says what is happening', async () => {
    const pkg = await upload(storylineFixture(), 'Still reading');
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, pkg.id);
    const ref = `lesson:${lesson.id}:scorm`;
    await dbQuery("UPDATE ai_content_sources SET status = 'running', status_reason = 'Reading the package now.' WHERE asset_ref = $1", [ref]);
    const person = await newPerson(adminA, fx.A);
    await assign(adminA, c.id, [person.id]);
    const me = await signIn(app, person);
    const [pub] = await dbQuery<{ public_id: string }>('SELECT public_id FROM lessons WHERE id = $1', [lesson.id]);
    const status = await me.get(`/api/learner/ai/tutor/lessons/${pub.public_id}/status`).expect(200);
    expect(status.body).toEqual(expect.objectContaining({ available: false, reason_code: 'TUTOR_NOT_READY', status_reason: 'Reading the package now.', can_read: [] }));
  });

  it('a second lesson using the same package reads it from the cache', async () => {
    const pkg = await upload(storylineFixture(), 'Cached escalations');
    const c = await buildCourse(adminA, { lessons: 0 });
    const first = await scormLesson(c.moduleId, pkg.id, 'First');
    await ingest.process({ assetRef: `lesson:${first.id}:scorm`, reason: 'e2e' });
    const cached = await dbQuery<{ n: number }>('SELECT count(*)::int AS n FROM ai_asset_cache WHERE content_hash = $1 AND extractor = $2',
      [`scorm:${await prefixOf(pkg.id)}`, SCORM_CACHE_EXTRACTOR]);
    expect(cached[0].n).toBe(1);

    const second = await scormLesson(c.moduleId, pkg.id, 'Second');
    const before = gets;
    expect(await ingest.process({ assetRef: `lesson:${second.id}:scorm`, reason: 'e2e' })).toBe('partial');
    expect(gets).toBe(before); // no file was opened
    expect((await chunksOf(second.id)).map((ch) => ch.locator.unit_title)).toEqual(['Welcome', 'Escalation steps']);
  });

  it("changing the lesson's package queues it again; a hosted-course launcher is unsupported; reconcile drops stale cached reads", async () => {
    const launcher = await upload(launcherFixture(), 'Leadership (hosted)');
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, launcher.id, 'Leadership');
    const ref = `lesson:${lesson.id}:scorm`;
    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('unsupported');
    expect(await sourceOf(ref)).toEqual(expect.objectContaining({
      status: 'unsupported', chunk_count: 0,
      status_reason: "This package only opens a course hosted on its authoring tool's website (for example Elucidat), so there is nothing inside it for the tutor to read.",
    }));

    const rise = await upload(riseFixture(), 'Data protection');
    await adminA.put(`/api/admin/lessons/${lesson.id}`).send({ scorm_package_id: rise.id }).expect(200);
    expect((await sourceOf(ref)).status).toBe('queued');
    expect(await ingest.process({ assetRef: ref, reason: 'e2e' })).toBe('partial');
    const chunks = await chunksOf(lesson.id);
    expect([...new Set(chunks.map((ch) => `${ch.locator.unit_kind} ${ch.locator.unit_index}: ${ch.locator.unit_title}`))]).toEqual([
      'lesson 1: Why privacy matters', 'lesson 2: Lawful bases',
    ]);
    const all = chunks.map((ch) => ch.chunk_text).join('\n').toLowerCase();
    for (const s of riseFixture().forbidden) expect({ s, leaked: all.includes(s.toLowerCase()) }).toEqual({ s, leaked: false });
    expect((await sourceOf(ref)).quarantined_blocks).toBe(4);

    // The launcher is no longer used: deleted, and the nightly reconcile drops its cached read.
    const launcherKey = `scorm:${await prefixOf(launcher.id)}`;
    expect((await dbQuery('SELECT 1 FROM ai_asset_cache WHERE content_hash = $1', [launcherKey])).length).toBe(1);
    await adminA.delete(`/api/admin/scorm/${launcher.id}`).expect(200);
    await ingest.reconcile();
    expect(await dbQuery('SELECT 1 FROM ai_asset_cache WHERE content_hash = $1', [launcherKey])).toEqual([]);
  });

  it('missing package files fail with a plain reason', async () => {
    const pkg = await upload(storylineFixture(), 'Vanishing');
    const prefix = await prefixOf(pkg.id);
    for (const k of [...bucket.keys()]) if (k.startsWith(prefix)) bucket.delete(k);
    const c = await buildCourse(adminA, { lessons: 0 });
    const lesson = await scormLesson(c.moduleId, pkg.id);
    expect(await ingest.process({ assetRef: `lesson:${lesson.id}:scorm`, reason: 'e2e' })).toBe('failed');
    expect((await sourceOf(`lesson:${lesson.id}:scorm`)).status_reason).toBe("The package's files are missing from storage. Upload the package again.");
  });
});
