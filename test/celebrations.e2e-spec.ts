/**
 * The Learner Home achievement celebration (CONTEXT.md "Achievement
 * celebration", owner request 2026-12-03): which events reach the queue,
 * once-only on the server, personal-best milestones with a silent baseline,
 * and that nobody can read or spend another learner's celebrations.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent, type Person } from './helpers';
import { assignCourse, completeCourse, makeCourse, notificationsOf, settle } from './support/3';

describe('celebrations', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  const made: number[] = [];

  const person = async (): Promise<Person> => {
    const p = await newPerson(adminA, fx.A);
    made.push(p.id);
    return p;
  };

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
  });
  afterAll(async () => {
    if (made.length) await dbQuery('UPDATE users SET is_active = 0 WHERE id = ANY($1)', [made]);
    await app.close();
  });

  it('a finished course queues its completion and the new skill; played once, never again', async () => {
    const course = await makeCourse(adminA);
    const skillName = `Celebrate ${Date.now()}`;
    const sk = (await adminA.post('/api/admin/skills').send({ name: skillName, domain: 'Technical' }).expect(201)).body.skill;
    await adminA.put(`/api/admin/skills/course/${course.id}`).send({ skills: [{ skillId: sk.id, level: 'beginner' }] })
      .expect((x) => expect(x.status).toBeLessThan(300));
    const p = await person();
    await assignCourse(adminA, course.id, [p.id]);
    const me = await signIn(app, p);
    await completeCourse(me, course);
    await settle();

    // One "skill gained" for the course, naming the skill, bell only.
    expect(await notificationsOf(p.id, 'skill_gained')).toEqual([
      expect.objectContaining({ title: `Skill gained: ${skillName}`, link: '/progress' }),
    ]);
    expect(await dbQuery("SELECT 1 FROM email_outbox WHERE type = 'skill_gained' AND user_id = $1", [p.id])).toHaveLength(0);

    const r = await me.get('/api/learner/celebrations').expect(200);
    const types = r.body.celebrations.map((c: { type: string }) => c.type);
    expect(types).toEqual(expect.arrayContaining(['course_completed', 'skill_gained']));
    // Only achievements: an assignment is never celebrated.
    expect(types).not.toContain('course_assigned');
    expect(r.body.celebrated_recently).toEqual([]);

    // Somebody else cannot spend them.
    const other = await signIn(app, await person());
    const ids = r.body.celebrations.map((c: { id: number }) => c.id);
    await other.post('/api/learner/celebrations/done').send({ ids }).expect(404);

    const done = await me.post('/api/learner/celebrations/done').send({ ids }).expect(200);
    expect(done.body.marked).toBe(ids.length);
    const after = await me.get('/api/learner/celebrations').expect(200);
    expect(after.body.celebrations).toEqual([]);
    // Each type is reported, so Home keeps that tile gold for the day.
    expect(after.body.celebrated_recently.map((x: { type: string }) => x.type).sort())
      .toEqual(expect.arrayContaining(['course_completed', 'skill_gained']));
    // A replay (refresh, another device) has nothing left to play.
    await me.post('/api/learner/celebrations/done').send({ ids }).expect(404);
  });

  it('a learning streak milestone is announced once, after a silent baseline', async () => {
    const course = await makeCourse(adminA, { lessons: 3 });
    const p = await person();
    await assignCourse(adminA, course.id, [p.id]);
    const me = await signIn(app, p);

    // The first Home visit records the baseline, before anything is reached,
    // so a new learner's first milestones are still news.
    await me.get('/api/learner/dashboard').expect(200);
    expect(await dbQuery("SELECT kind, value FROM learner_milestones WHERE user_id = $1 ORDER BY kind", [p.id]))
      .toEqual(expect.arrayContaining([{ kind: 'points', value: 0 }, { kind: 'streak', value: 0 }]));
    expect(await dbQuery("SELECT value FROM learner_milestones WHERE user_id = $1 AND kind = 'streak'", [p.id])).toEqual([{ value: 0 }]);

    // Three days in a row, ending today.
    for (let d = 0; d < 3; d++) {
      await dbQuery(
        "INSERT INTO user_lesson_completions (organization_id, user_id, lesson_id, completed_at) VALUES ($1, $2, $3, now() - ($4 || ' days')::interval)",
        [fx.A.id, p.id, course.lessonIds[d], d],
      );
    }
    await me.get('/api/learner/badges').expect(200);
    await settle();
    const streak = await dbQuery("SELECT title, subject_id FROM notifications WHERE user_id = $1 AND type = 'streak_milestone'", [p.id]);
    expect(streak).toEqual([{ title: '3-day learning streak', subject_id: 3 }]);
    const queue = (await me.get('/api/learner/celebrations').expect(200)).body.celebrations;
    expect(queue.map((c: { type: string }) => c.type)).toContain('streak_milestone');

    // Evaluated again: already reached, nothing new.
    await me.get('/api/learner/badges').expect(200);
    await settle();
    expect(await dbQuery("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'streak_milestone'", [p.id])).toHaveLength(1);
  });

  it('a 101-day streak shows on Home and reaches the 100-day milestone (the window once stopped at 60)', async () => {
    const course = await makeCourse(adminA, { lessons: 101 });
    const p = await person();
    await assignCourse(adminA, course.id, [p.id]);
    const me = await signIn(app, p);
    await me.get('/api/learner/dashboard').expect(200); // silent baseline
    await dbQuery(
      `INSERT INTO user_lesson_completions (organization_id, user_id, lesson_id, completed_at)
       SELECT $1, $2, l, now() - ((i - 1) || ' days')::interval
       FROM unnest($3::int[]) WITH ORDINALITY AS t(l, i)`,
      [fx.A.id, p.id, course.lessonIds],
    );
    const dash = (await me.get('/api/learner/dashboard').expect(200)).body;
    expect(dash.streak).toBe(101);
    await settle();
    const titles = (await dbQuery("SELECT title FROM notifications WHERE user_id = $1 AND type = 'streak_milestone'", [p.id])).map((r: { title: string }) => r.title);
    expect(titles).toContain('100-day learning streak');
  });

  it('a learner who already holds a milestone is not told about it when this starts', async () => {
    const course = await makeCourse(adminA, { lessons: 3 });
    const p = await person();
    await assignCourse(adminA, course.id, [p.id]);
    for (let d = 0; d < 3; d++) {
      await dbQuery(
        "INSERT INTO user_lesson_completions (organization_id, user_id, lesson_id, completed_at) VALUES ($1, $2, $3, now() - ($4 || ' days')::interval)",
        [fx.A.id, p.id, course.lessonIds[d], d],
      );
    }
    const me = await signIn(app, p);
    await me.get('/api/learner/badges').expect(200);
    await settle();
    expect(await dbQuery("SELECT value FROM learner_milestones WHERE user_id = $1 AND kind = 'streak' ORDER BY value", [p.id]))
      .toEqual([{ value: 0 }, { value: 3 }]);
    expect(await dbQuery("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'streak_milestone'", [p.id])).toHaveLength(0);
  });

  it('is a learner route, and refuses an empty or malformed list', async () => {
    await adminA.get('/api/learner/celebrations').expect(403);
    const me = await signIn(app, await person());
    await me.post('/api/learner/celebrations/done').send({ ids: [] }).expect(400);
    await me.post('/api/learner/celebrations/done').send({ ids: ['x'] }).expect(400);
  });
});
