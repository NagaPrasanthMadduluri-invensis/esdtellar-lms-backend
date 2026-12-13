/**
 * Broad questions ("what did I learn in this course?", "summarise this
 * lesson"), conversational turns and the wider fallback pass, end to end
 * against the fake model. Chunks are written straight into the index, as in
 * ai-tutor.e2e-spec.ts. See docs-notes/TUTOR-NOTES.md.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent, type Person } from './helpers';
import { assign, buildCourse, type BuiltCourse } from './support/2';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeAi = require('./fake-ai') as { requests: () => { url: string; body: Record<string, any> }[] };

async function addChunk(courseId: number, moduleId: number, lessonId: number, text: string, locator: Record<string, unknown> = {}, heading: string | null = null) {
  const [{ organization_id: org }] = await dbQuery<{ organization_id: number }>('SELECT organization_id FROM lessons WHERE id = $1', [lessonId]);
  const ref = `lesson:${lessonId}:body`;
  const [src] = await dbQuery<{ id: number }>(
    `INSERT INTO ai_content_sources (organization_id, course_id, lesson_id, asset_ref, content_type, source_version, status, chunk_count)
     VALUES ($1, $2, $3, $4, 'article', 'v1', 'ready', 1)
     ON CONFLICT (asset_ref) DO UPDATE SET chunk_count = ai_content_sources.chunk_count + 1 RETURNING id`,
    [org, courseId, lessonId, ref],
  );
  await dbQuery(
    `INSERT INTO ai_content_chunks (source_id, organization_id, course_id, module_id, lesson_id, asset_ref, content_type, locator, heading, chunk_text, token_count)
     VALUES ($1, $2, $3, $4, $5, $6, 'article', $7, $8, $9, 50)`,
    [src.id, org, courseId, moduleId, lessonId, ref, JSON.stringify(locator), heading, text],
  );
}

const setTutor = (orgId: number, on: boolean) =>
  dbQuery('UPDATE organizations SET ai_tutor_enabled = $2 WHERE id = $1', [orgId, on ? 1 : 0]);
const tutorRequests = () => fakeAi.requests().filter((r) => r.body?.response_format?.json_schema?.name === 'tutor_answer');
const lastTutorRequest = () => tutorRequests().at(-1)!;
const userText = (req: { body: Record<string, any> }) => req.body.messages.find((m: { role: string }) => m.role === 'user').content as string;
const systemText = (req: { body: Record<string, any> }) => req.body.messages[0].content as string;
const pub = async (lessonId: number) =>
  (await dbQuery<{ public_id: string }>('SELECT public_id FROM lessons WHERE id = $1', [lessonId]))[0].public_id;

describe('AI tutor: broad questions, small talk, wider fallback', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let course: BuiltCourse;
  let other: BuiltCourse;
  let person: Person;
  let me: Agent;
  let lessonPubs: string[];
  const TITLES = ['Glove safety basics', 'Reporting a tear', 'Storing your kit', 'Final graded test QZXT'];

  const ask = (body: Record<string, unknown>, agent: Agent = me, lessonPub = lessonPubs[1]) =>
    agent.post('/api/learner/ai/tutor/messages').send({ lesson_id: lessonPub, course_id: course.publicId, page_context: 'learning', ...body });

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    await setTutor(fx.A.id, false); // the spec writes the index itself (see ai-tutor.e2e-spec.ts)
    course = await buildCourse(adminA, { lessons: 4 });
    other = await buildCourse(adminA, { lessons: 1 });
    for (const [i, id] of course.lessonIds.entries()) await dbQuery('UPDATE lessons SET title = $2 WHERE id = $1', [id, TITLES[i]]);
    await dbQuery("UPDATE lessons SET title = 'Secret other course lesson OTHRX' WHERE id = $1", [other.lessonIds[0]]);
    // The 4th lesson is a graded test: never in the outline, never read.
    await dbQuery("UPDATE lessons SET content_type = 'quiz' WHERE id = $1", [course.lessonIds[3]]);
    lessonPubs = await Promise.all(course.lessonIds.map(pub));

    const [l1, l2, l3, quiz] = course.lessonIds;
    const c = (lessonId: number, text: string, section?: string) =>
      addChunk(course.id, course.moduleId, lessonId, text, section ? { heading_anchor_id: section, section_title: section } : {}, section ?? null);
    await c(l1, 'Check your gloves before every shift for holes and wear.', 'Checking');
    await c(l1, 'Nitrile gloves suit chemical work; cotton gloves suit dry handling.', 'Choosing');
    await c(l1, 'Throw away gloves that are torn, stiff or discoloured.', 'Disposal');
    await c(l2, 'Report any tear to the shift lead at once, before going on.', 'Who to tell');
    await c(l2, 'Fill in the damage form within the same shift.', 'The damage form');
    await c(l2, 'Escalation goes to the safety officer when the lead is away.', 'Escalation');
    await c(l3, 'Store spare gloves in a cool dry locker away from sunlight.', 'Storage');
    await c(quiz, 'Answer key QZXT: Q1 is B, Q2 is D.');
    await addChunk(other.id, other.moduleId, other.lessonIds[0], 'Other course text OTHRX that this learner must never see.');

    person = await newPerson(adminA, fx.A);
    me = await signIn(app, person);
    await assign(adminA, course.id, [person.id]);
    // Lessons 1 and 2 done: all three readable lessons open, two completed.
    for (const id of [l1, l2]) {
      await dbQuery('INSERT INTO user_lesson_completions (user_id, lesson_id, organization_id) VALUES ($1, $2, $3)', [person.id, id, fx.A.id]);
    }
    await setTutor(fx.A.id, true);
  });
  afterAll(async () => {
    await setTutor(fx.A.id, false);
    await app.close();
  });

  it('"what did I learn in this course" recaps the completed lessons, citing several, with the outline', async () => {
    const r = await ask({ user_message: 'Now can you tell what i had leaarned in this course ?' }).expect(200);
    expect(r.body.grounded).toBe(true);
    expect(r.body.answer_markdown).toMatch(/^From the lessons you've completed:/);
    const cited = new Set(r.body.citations.map((c: { lesson_id: string }) => c.lesson_id));
    expect([...cited].sort()).toEqual([lessonPubs[0], lessonPubs[1]].sort());
    expect(r.body.citations.length).toBeGreaterThanOrEqual(4);

    const req = lastTutorRequest();
    const user = userText(req);
    expect(user).toContain('<overview_request scope="course" basis="completed" completed="2"/>');
    expect(user).toContain(`<lesson title="${TITLES[2]}" readable="yes" completed="no"/>`);
    expect(user).not.toContain('cool dry locker'); // not completed: in the outline, not recapped
    expect(user).not.toContain('QZXT');
    expect(user).not.toContain('OTHRX');
    expect(systemText(req)).toContain('BROAD QUESTIONS');
    const wire = JSON.stringify(req.body);
    expect(wire).not.toContain(person.email);
    expect(wire).not.toContain(person.firstName);
  });

  it('"summarise this lesson" cites only the current lesson, sampled in order', async () => {
    const r = await ask({ user_message: 'summarise this lesson' }).expect(200);
    expect(r.body.grounded).toBe(true);
    expect(r.body.citations.length).toBe(3);
    expect(r.body.citations.every((c: { lesson_id: string }) => c.lesson_id === lessonPubs[1])).toBe(true);
    expect(r.body.citations.map((c: { label: string }) => c.label)).toEqual(['Section: Who to tell', 'Section: The damage form', 'Section: Escalation']);
    const user = userText(lastTutorRequest());
    expect(user).toContain('<overview_request scope="lesson" basis="lesson"/>');
    expect(user).not.toContain('<course_outline>');
  });

  it('"what is this course about" recaps every open lesson; graded tests never appear', async () => {
    const r = await ask({ user_message: 'What is this course about?' }).expect(200);
    expect(r.body.grounded).toBe(true);
    // All 7 excerpts are sent (the fake cites the first 6).
    expect(new Set(r.body.citations.map((c: { lesson_id: string }) => c.lesson_id)).size).toBeGreaterThanOrEqual(2);
    const user = userText(lastTutorRequest());
    expect(user.match(/<lesson_context /g)).toHaveLength(7);
    expect(user).toContain('cool dry locker');
    expect(user).toContain('basis="available" completed="2"');
    for (const t of TITLES.slice(0, 3)) expect(user).toContain(t);
    expect(user).not.toContain('QZXT');
    expect(user).not.toContain('Answer key');
  });

  it("a learner can't get outline items or text from a course they aren't enrolled in, nor from locked lessons", async () => {
    // A new learner: only lesson 1 is open.
    const fresh = await newPerson(adminA, fx.A);
    const agent = await signIn(app, fresh);
    await assign(adminA, course.id, [fresh.id]);
    const r = await ask({ user_message: 'what is this course about' }, agent, lessonPubs[0]).expect(200);
    expect(r.body.grounded).toBe(true);
    const user = userText(lastTutorRequest());
    expect(user).toContain(TITLES[0]);
    expect(user).not.toContain(TITLES[1]);
    expect(user).not.toContain('shift lead');
    expect(user).not.toContain('OTHRX');
    // The other course: refused before any retrieval.
    const before = tutorRequests().length;
    const otherPub = await pub(other.lessonIds[0]);
    const x = await agent.post('/api/learner/ai/tutor/messages')
      .send({ lesson_id: otherPub, course_id: other.publicId, page_context: 'learning', user_message: 'what is this course about' });
    expect(x.status).toBe(403);
    expect(tutorRequests().length).toBe(before);
  });

  it('hint-only still holds for a broad question during a graded assessment', async () => {
    const r = await ask({ user_message: 'what are the key points', page_context: 'graded_assessment' }).expect(200);
    expect(r.body.mode).toBe('hint_only');
    const sys = systemText(lastTutorRequest());
    expect(sys).toContain('ASSESSMENT IN PROGRESS');
    expect(sys).toContain('do not restate any');
    expect(sys).not.toContain('TEACHING STYLE');
  });

  it('small talk gets a fixed reply: no model call, no allowance used, follow-ups from section titles', async () => {
    const before = tutorRequests().length;
    const [{ n: used }] = await dbQuery<{ n: number }>('SELECT coalesce(sum(messages), 0)::int AS n FROM ai_tutor_usage WHERE user_id = $1', [person.id]);
    const r = await ask({ user_message: 'hi i have one more doubt' }).expect(200);
    expect(r.body).toEqual(expect.objectContaining({ grounded: true, citations: [], mode: 'tutor' }));
    expect(r.body.answer_markdown).toBe(`Hi! Ask me anything about "${TITLES[1]}", for example one of the questions below.`);
    expect(r.body.suggested_followups).toEqual([
      'Summarise this lesson', 'What does the lesson say about Who to tell?', 'What does the lesson say about The damage form?',
    ]);
    const cap = await ask({ user_message: 'So no AI' }).expect(200);
    expect(cap.body.answer_markdown).toMatch(/^I'm the AI tutor for this course/);
    expect(tutorRequests().length).toBe(before);
    const [{ n: after }] = await dbQuery<{ n: number }>('SELECT coalesce(sum(messages), 0)::int AS n FROM ai_tutor_usage WHERE user_id = $1', [person.id]);
    expect(after).toBe(used);
    // Stored, so a re-opened conversation reads in order.
    const conv = await me.get(`/api/learner/ai/tutor/conversations/${r.body.conversation_id}`).expect(200);
    expect(conv.body.messages.map((m: { role: string }) => m.role)).toEqual(['learner', 'tutor']);
    // A greeting followed by a real question is a real question.
    await ask({ user_message: 'Hi, who do I report a tear to?' }).expect(200);
    expect(tutorRequests().length).toBe(before + 1);
  });

  it('a question keyword search misses gets one wider pass before "not covered"', async () => {
    // "escalatory" stems apart from "escalation"; the prefix pass finds it.
    const r = await ask({ user_message: 'escalatory?' }).expect(200);
    expect(r.body.grounded).toBe(true);
    expect(userText(lastTutorRequest())).toContain('safety officer');
    // Nothing anywhere: the nearest chunks of this lesson are tried, then the fallback.
    const n = await ask({ user_message: 'What is the Zephyrine protocol?' }).expect(200);
    expect(n.body.grounded).toBe(false);
    expect(n.body.answer_markdown).toMatch(/couldn't find that in its lessons/);
    expect(userText(lastTutorRequest())).toContain('shift lead');
  });

  it('the admin preview takes the same path, over every live lesson, without progress', async () => {
    const r = await adminA.post('/api/admin/ai/tutor/preview').send({ lesson_id: lessonPubs[0], user_message: 'what is this course about' }).expect(200);
    expect(r.body.grounded).toBe(true);
    const user = userText(lastTutorRequest());
    expect(user).toContain('<overview_request scope="course" basis="all"/>');
    expect(user).not.toContain('QZXT');
    const hi = await adminA.post('/api/admin/ai/tutor/preview').send({ lesson_id: lessonPubs[0], user_message: 'thanks' }).expect(200);
    expect(hi.body.answer_markdown).toMatch(/^You're welcome!/);
  });
});
