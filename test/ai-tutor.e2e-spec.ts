/**
 * The learner's AI tutor (v2 docs/ai-tutor/03, 04), end to end against the
 * fake model (test/fake-ai.js). Chunks are written straight into the index so
 * this spec tests access, retrieval bounds, guardrails and storage — the
 * indexer has its own spec.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent, type Person } from './helpers';
import { assign, buildCourse, type BuiltCourse } from './support/2';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeAi = require('./fake-ai') as { requests: () => { url: string; body: Record<string, any> }[] };

async function addChunk(course: BuiltCourse, lessonId: number, text: string, locator: Record<string, unknown>, contentType = 'article') {
  const [{ organization_id: org }] = await dbQuery<{ organization_id: number }>('SELECT organization_id FROM lessons WHERE id = $1', [lessonId]);
  const ref = `lesson:${lessonId}:body`;
  const [src] = await dbQuery<{ id: number }>(
    `INSERT INTO ai_content_sources (organization_id, course_id, lesson_id, asset_ref, content_type, source_version, status, chunk_count)
     VALUES ($1, $2, $3, $4, $5, 'v1', 'ready', 1)
     ON CONFLICT (asset_ref) DO UPDATE SET chunk_count = ai_content_sources.chunk_count + 1 RETURNING id`,
    [org, course.id, lessonId, ref, contentType],
  );
  await dbQuery(
    `INSERT INTO ai_content_chunks (source_id, organization_id, course_id, module_id, lesson_id, asset_ref, content_type, locator, chunk_text, token_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 50)`,
    [src.id, org, course.id, course.moduleId, lessonId, ref, contentType, JSON.stringify(locator), text],
  );
}

const setTutor = (orgId: number, on: boolean) =>
  dbQuery('UPDATE organizations SET ai_tutor_enabled = $2 WHERE id = $1', [orgId, on ? 1 : 0]);

const lastTutorRequest = () => [...fakeAi.requests()].reverse().find((r) => r.body?.response_format?.json_schema?.name === 'tutor_answer');

describe('AI tutor', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let course: BuiltCourse;
  let other: BuiltCourse;
  let person: Person;
  let me: Agent;
  let lessonPub: string;
  let coursePub: string;

  /** A fresh learner on the course: each has its own burst limit (10 a minute) and daily count. */
  const enrolled = async () => {
    const p = await newPerson(adminA, fx.A);
    await assign(adminA, course.id, [p.id]);
    return { person: p, agent: await signIn(app, p) };
  };

  const ask = (body: Record<string, unknown>, agent: Agent = me) =>
    agent.post('/api/learner/ai/tutor/messages').send({ lesson_id: lessonPub, course_id: coursePub, page_context: 'learning', ...body });

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    // This spec writes the index itself, so the real reader must not touch
    // these courses: the switch is set in the database (the admin switch
    // re-reads every course in the background and would race these rows; it
    // has its own tests in ai-tutor-foundation and ai-tutor-ingest).
    await setTutor(fx.A.id, false);
    course = await buildCourse(adminA, { lessons: 2 });
    other = await buildCourse(adminA);
    person = await newPerson(adminA, fx.A);
    me = await signIn(app, person);
    await assign(adminA, course.id, [person.id]);
    const [l] = await dbQuery<{ public_id: string }>('SELECT public_id FROM lessons WHERE id = $1', [course.lessonIds[0]]);
    lessonPub = l.public_id;
    coursePub = course.publicId;
  });
  afterAll(async () => {
    await setTutor(fx.A.id, false);
    await setTutor(fx.B.id, false);
    await app.close();
  });

  it('is off until the organization turns it on', async () => {
    const s = await me.get(`/api/learner/ai/tutor/lessons/${lessonPub}/status`).expect(200);
    expect(s.body).toEqual(expect.objectContaining({ available: false, reason_code: 'TUTOR_DISABLED' }));
    const r = await ask({ user_message: 'hello' }).expect(403);
    expect(r.body.code).toBe('TUTOR_DISABLED');
    await setTutor(fx.A.id, true);
  });

  it('says it has nothing to read when the lesson is not indexed', async () => {
    const s = await me.get(`/api/learner/ai/tutor/lessons/${lessonPub}/status`).expect(200);
    expect(s.body).toEqual(expect.objectContaining({ available: false, reason_code: 'TUTOR_NO_CONTENT' }));
    const before = fakeAi.requests().length;
    const r = await ask({ user_message: 'What is escalation?' }).expect(200);
    expect(r.body).toEqual(expect.objectContaining({ grounded: false, citations: [] }));
    expect(r.body.answer_markdown).toMatch(/can't read this lesson/);
    expect(fakeAi.requests().length).toBe(before); // no model call without content
  });

  it('answers from the lesson with a server-built citation, sending no personal data', async () => {
    await addChunk(course, course.lessonIds[0], 'Escalation starts with the team lead, then the risk owner.', {
      heading_anchor_id: 'sec-1-escalation', section_title: 'Escalation',
    });
    const s = await me.get(`/api/learner/ai/tutor/lessons/${lessonPub}/status`).expect(200);
    expect(s.body).toEqual(expect.objectContaining({ available: true, mode: 'tutor', can_read: [{ content_type: 'article', label: 'Lesson text', status: 'ready', status_reason: null, read_by: 'text' }] }));

    const r = await ask({
      user_message: `I am ${person.firstName} Temp (${person.email}), call +91 98765 43210. How does escalation work?`,
      active_locator: { section_id: 'sec-1-escalation' },
    }).expect(200);
    expect(r.body).toEqual(expect.objectContaining({ mode: 'tutor', grounded: true }));
    expect(r.body.answer_markdown).toBe('The lesson explains this [Section: Escalation]. What would you try first?');
    expect(r.body.citations).toEqual([expect.objectContaining({
      content_type: 'article', label: 'Section: Escalation', lesson_id: lessonPub,
      locator_json: { heading_anchor_id: 'sec-1-escalation', section_title: 'Escalation' },
    })]);
    expect(r.body.suggested_followups).toEqual(['What comes next?']);
    expect(r.body.usage.messages_left_today).toBe(38);

    const sent = lastTutorRequest()!;
    const wire = JSON.stringify(sent.body);
    expect(wire).not.toContain(person.email);
    expect(wire).not.toContain(person.firstName);
    expect(wire).not.toContain('98765');
    expect(wire).toContain('[email]');
    expect(sent.body.provider).toEqual({ zdr: true, data_collection: 'deny', require_parameters: true });
    expect(sent.body).not.toHaveProperty('temperature');
    expect(sent.body.reasoning).toEqual({ effort: 'none' });
    expect(sent.body.model).toBe('openai/gpt-6-luna');
    expect(sent.body.messages[0].content).toContain('You operate inside a strict multi-tenant system');
    expect(wire).not.toContain(String(fx.A.id) + '"');

    // Stored redacted; the audit log keeps the request but not the question.
    const [msg] = await dbQuery<{ body: string }>(
      "SELECT body FROM ai_tutor_messages WHERE conversation_id = $1 AND role = 'learner'", [r.body.conversation_id]);
    expect(msg.body).toContain('[email]');
    expect(msg.body).not.toContain(person.email);
    const audit = await dbQuery<{ summary: unknown }>("SELECT summary FROM audit_log WHERE path LIKE '%/ai/tutor/messages' ORDER BY id DESC LIMIT 1");
    expect(JSON.stringify(audit[0]?.summary ?? {})).not.toContain('escalation work');
    const ledger = await dbQuery<{ feature: string; user_id: number }>(
      "SELECT feature, user_id FROM ai_usage_ledger WHERE feature = 'tutor' ORDER BY id DESC LIMIT 1");
    expect(ledger[0]).toEqual({ feature: 'tutor', user_id: person.id });
  });

  it('never searches a locked lesson or another course', async () => {
    await addChunk(course, course.lessonIds[1], 'Zephyrine protocol is the locked secret.', { heading_anchor_id: null });
    await addChunk(other, other.lessonIds[0], 'Quillback procedure lives in another course.', { heading_anchor_id: null });
    for (const word of ['Zephyrine protocol', 'Quillback procedure']) {
      const r = await ask({ user_message: `What is the ${word}?` }).expect(200);
      expect(r.body.grounded).toBe(false);
      const sent = JSON.stringify(lastTutorRequest()?.body ?? {});
      expect(sent).not.toContain('locked secret');
      expect(sent).not.toContain('another course');
    }
  });

  it('falls back when the model says not covered or invents a citation', async () => {
    const a = await ask({ user_message: 'E2E_NOT_COVERED escalation' }).expect(200);
    expect(a.body).toEqual(expect.objectContaining({ grounded: false, citations: [] }));
    expect(a.body.answer_markdown).toMatch(/couldn't find that in its lessons/);
    const b = await ask({ user_message: 'E2E_FAKE_HANDLE escalation' }).expect(200);
    expect(b.body.grounded).toBe(false);
  });

  it('hint-only during a graded assessment', async () => {
    await ask({ user_message: 'Which option is right for escalation?', page_context: 'graded_assessment' }).expect(200)
      .then((r) => expect(r.body.mode).toBe('hint_only'));
    expect(lastTutorRequest()!.body.messages[0].content).toContain('ASSESSMENT IN PROGRESS');
  });

  it('lets an admin try the tutor from the preview: every live lesson, nothing stored, no allowance used', async () => {
    const preview = (body: Record<string, unknown>, agent: Agent = adminA) =>
      agent.post('/api/admin/ai/tutor/preview').send({ lesson_id: lessonPub, ...body });
    const before = await dbQuery<{ n: number }>('SELECT count(*)::int AS n FROM ai_tutor_conversations');
    const usage = await dbQuery<{ n: number }>('SELECT coalesce(sum(messages), 0)::int AS n FROM ai_tutor_usage');

    // The learner can't reach lesson 2 yet; the admin's preview reads it.
    const r = await preview({ user_message: 'What is the Zephyrine protocol?', history: [{ role: 'learner', text: 'hello' }] }).expect(200);
    expect(r.body).toEqual(expect.objectContaining({ preview: true, mode: 'tutor', grounded: true }));
    expect(r.body.citations[0]).toEqual(expect.objectContaining({ lesson_id: expect.any(String) }));
    expect(r.body).not.toHaveProperty('conversation_id');
    expect(JSON.stringify(lastTutorRequest()!.body)).toContain('locked secret');

    expect((await dbQuery<{ n: number }>('SELECT count(*)::int AS n FROM ai_tutor_conversations'))[0].n).toBe(before[0].n);
    expect((await dbQuery<{ n: number }>('SELECT coalesce(sum(messages), 0)::int AS n FROM ai_tutor_usage'))[0].n).toBe(usage[0].n);
    const ledger = await dbQuery<{ feature: string }>('SELECT feature FROM ai_usage_ledger ORDER BY id DESC LIMIT 1');
    expect(ledger[0].feature).toBe('tutor_preview');

    await preview({ user_message: 'Which option is right?', page_context: 'graded_assessment' }).expect(200)
      .then((x) => expect(x.body.mode).toBe('hint_only'));
    await preview({ user_message: '' }).expect(400);
    await preview({ user_message: 'x', history: Array.from({ length: 9 }, () => ({ role: 'learner', text: 'a' })) }).expect(400);
    await preview({ user_message: 'x' }, me).expect(403);
    await setTutor(fx.B.id, true); // another org with the tutor on: this lesson isn't theirs
    await preview({ user_message: 'x' }, await signIn(app, fx.B.admin)).expect(404);
    await setTutor(fx.B.id, false);
    await setTutor(fx.A.id, false);
    const off = await preview({ user_message: 'x' }).expect(403);
    expect(off.body.code).toBe('TUTOR_DISABLED');
    await setTutor(fx.A.id, true);
  });

  it('refuses other learners, other orgs and a course mismatch; validates input', async () => {
    const stranger = await signIn(app, await newPerson(adminA, fx.A));
    expect((await ask({ user_message: 'escalation?' }, stranger)).status).toBe(403);
    // Another org's learner, with the tutor on in their org too: the lesson isn't theirs.
    await setTutor(fx.B.id, true);
    const learnerB = await signIn(app, fx.B.learner);
    expect((await ask({ user_message: 'escalation?' }, learnerB)).status).toBe(404);
    const { agent } = await enrolled();
    await ask({ user_message: 'x', course_id: other.publicId }, agent).expect(400);
    await ask({ user_message: '' }, agent).expect(400);
    await ask({ user_message: 'x'.repeat(1501) }, agent).expect(400);
    await ask({ user_message: 'x', page_context: 'exam' }, agent).expect(400);
    await agent.post('/api/learner/ai/tutor/messages').send({ user_message: 'x' }).expect(400);
  });

  it('keeps a conversation the learner can re-open and delete; nobody else can', async () => {
    const { agent: me } = await enrolled();
    const first = await ask({ user_message: 'How does escalation start?' }, me).expect(200);
    const id = first.body.conversation_id;
    await ask({ user_message: 'And then?', conversation_id: id }, me).expect(200);
    const got = await me.get(`/api/learner/ai/tutor/conversations/${id}`).expect(200);
    expect(got.body.messages.map((m: { role: string }) => m.role)).toEqual(['learner', 'tutor', 'learner', 'tutor']);
    expect(got.body.messages[0]).toEqual(expect.objectContaining({ role: 'learner', text: 'How does escalation start?' }));
    expect(got.body.messages[1]).toEqual(expect.objectContaining({
      role: 'tutor', answer_markdown: first.body.answer_markdown, citations: first.body.citations, grounded: true }));
    expect(got.body.messages[1]).not.toHaveProperty('body');
    // The second turn carried the first as history.
    expect(JSON.stringify(lastTutorRequest()!.body)).toContain('<conversation>');

    const stranger = await signIn(app, await newPerson(adminA, fx.A));
    await stranger.get(`/api/learner/ai/tutor/conversations/${id}`).expect(404);
    await stranger.delete(`/api/learner/ai/tutor/conversations/${id}`).expect(404);
    await ask({ user_message: 'x', conversation_id: '00000000-0000-0000-0000-000000000000' }, me).expect(404);
    await me.delete(`/api/learner/ai/tutor/conversations/${id}`).expect(200);
    await me.get(`/api/learner/ai/tutor/conversations/${id}`).expect(404);
  });

  it('stops at the daily cap', async () => {
    const { person, agent: me } = await enrolled();
    await ask({ user_message: 'escalation?' }, me).expect(200);
    await dbQuery('UPDATE ai_tutor_usage SET messages = 40 WHERE user_id = $1', [person.id]);
    const r = await ask({ user_message: 'escalation?' }, me).expect(429);
    expect(r.body).toEqual(expect.objectContaining({ code: 'TUTOR_LIMIT_REACHED' }));
    expect(r.body.resets_at).toMatch(/T18:30:00.000Z$/);
    const s = await me.get(`/api/learner/ai/tutor/lessons/${lessonPub}/status`).expect(200);
    expect(s.body.messages_left_today).toBe(0);
  });
});
