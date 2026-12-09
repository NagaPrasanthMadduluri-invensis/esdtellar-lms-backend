/**
 * Learner Home (CONTEXT.md §15 Home, Home search):
 * - GET /api/learner/dashboard gives each course its NEXT lesson, so Home's
 *   play button opens the lesson itself, and none once every lesson is done;
 * - GET /api/learner/search finds courses, paths, sessions, posts, people and
 *   certificates the learner can already open, never another organisation's,
 *   and treats % and _ literally.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { INDIA_TODAY_SQL, anon, dbQuery, fixtures, newPerson, signIn, uniq, type Agent } from './helpers';
import { makeCourse, type CourseFx } from './support/4';

describe('learner home', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let learnerA: Agent;
  let learnerB: Agent;
  let course: CourseFx;
  let otherOrgCourse: CourseFx;
  const word = uniq('Quokka');

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    learnerA = await signIn(app, fx.A.learner);
    learnerB = await signIn(app, fx.B.learner);
    course = await makeCourse(adminA, { assign: [fx.A.learner.id], lessons: 2, minutes: 15 });
    await dbQuery('UPDATE courses SET name = $1 WHERE id = $2', [`${word} basics`, course.id]);
    otherOrgCourse = await makeCourse(adminB, { assign: [fx.B.learner.id], lessons: 1 });
    await dbQuery('UPDATE courses SET name = $1 WHERE id = $2', [`${word} for org B`, otherOrgCourse.id]);
  });
  afterAll(async () => {
    await app.close();
  });

  describe('dashboard next lesson', () => {
    it('names the first lesson not yet done, by its public id', async () => {
      const dash = (await learnerA.get('/api/learner/dashboard').expect(200)).body;
      const row = dash.enrolled_courses.find((c: { course: { id: number } }) => c.course.id === course.id);
      expect(row.next_lesson).toMatchObject({ id: course.lessons[0].publicId, title: 'Lesson 1', duration_minutes: 15 });
    });

    it('moves on after a lesson is completed, and is null once the course is done', async () => {
      await learnerA.post(`/api/learner/lessons/${course.lessons[0].publicId}/complete`).expect((r) => {
        if (r.status >= 300) throw new Error(`complete: ${r.status}`);
      });
      let dash = (await learnerA.get('/api/learner/dashboard').expect(200)).body;
      let row = dash.enrolled_courses.find((c: { course: { id: number } }) => c.course.id === course.id);
      expect(row.next_lesson.id).toBe(course.lessons[1].publicId);

      await learnerA.post(`/api/learner/lessons/${course.lessons[1].publicId}/complete`);
      dash = (await learnerA.get('/api/learner/dashboard').expect(200)).body;
      row = dash.enrolled_courses.find((c: { course: { id: number } }) => c.course.id === course.id);
      expect(row.next_lesson).toBeNull();
    });
  });

  describe('My courses rows carry what Home\'s Do now card shows (owner 2026-12-08)', () => {
    it('lesson counts, the next lesson, and the video resume point once one was watched', async () => {
      const person = await newPerson(adminA, fx.A);
      const agent = await signIn(app, person);
      const c = await makeCourse(adminA, { assign: [person.id], lessons: 1, minutes: 40 });
      const rowOf = async () =>
        (await agent.get('/api/learner/courses').expect(200)).body.courses.find(
          (r: { course: { id: number } }) => r.course.id === c.id,
        );
      let row = await rowOf();
      expect(row).toMatchObject({ lessonsCount: 1, completedLessons: 0, totalMinutes: 40, remainingMinutes: 40 });
      expect(row.nextLesson).toMatchObject({ id: c.lessons[0].publicId, title: 'Lesson 1', resume_seconds: null, started: false });

      const [{ organization_id: org }] = await dbQuery<{ organization_id: number }>(
        'SELECT organization_id FROM users WHERE id = $1',
        [person.id],
      );
      await dbQuery(
        `INSERT INTO lesson_video_progress (organization_id, user_id, lesson_id, watched_seconds, last_position_seconds)
         VALUES ($1, $2, $3, 912, 912)`,
        [org, person.id, c.lessons[0].id],
      );
      row = await rowOf();
      expect(row.nextLesson).toMatchObject({ resume_seconds: 912, started: true });
    });

    it('carries the stage tag Do now shows, built from the course data', async () => {
      const person = await newPerson(adminA, fx.A);
      const agent = await signIn(app, person);
      const c = await makeCourse(adminA, { assign: [person.id], lessons: 1, minutes: 40 });
      const rowOf = async () =>
        (await agent.get('/api/learner/courses').expect(200)).body.courses.find(
          (r: { course: { id: number } }) => r.course.id === c.id,
        );
      expect((await rowOf()).stage).toMatchObject({ key: 'none', label: 'Not started', message: '40 min in all · one sitting', tone: 'idle' });

      // Due tomorrow (a day either side still reads Due soon): the status wins over the % stage.
      await dbQuery(
        `UPDATE user_course_assignments SET due_date = (${INDIA_TODAY_SQL} + 1) WHERE user_id = $1 AND course_id = $2`,
        [person.id, c.id],
      );
      const soon = (await rowOf()).stage;
      expect(soon).toMatchObject({ key: 'dueSoon', label: 'Due soon' });
      expect(soon.message).toMatch(/^Due (today|tomorrow|in 2 days) · 40 min to go$/);
    });

    it('one card state, first match wins; points split; how the course came to them (owner brief 2026-12-08)', async () => {
      const person = await newPerson(adminA, fx.A);
      const agent = await signIn(app, person);
      const c = await makeCourse(adminA, { assign: [person.id], lessons: 1, minutes: 40 });
      const rowOf = async () =>
        (await agent.get('/api/learner/courses').expect(200)).body.courses.find(
          (r: { course: { id: number } }) => r.course.id === c.id,
        );
      let row = await rowOf();
      expect(row.state).toBe('not_started');
      expect(row.source).toBe('assigned');
      expect(row.points).toMatchObject({ basePoints: expect.any(Number), bonusEligible: expect.any(Boolean) });
      expect(row.points.basePoints).toBeGreaterThan(0);

      // Self-enrolled: the learner is their own assigner.
      await dbQuery('UPDATE user_course_assignments SET assigned_by = user_id WHERE user_id = $1 AND course_id = $2', [person.id, c.id]);
      expect((await rowOf()).source).toBe('self');

      // No stored date, assigned 50 days ago (owner 2026-12-08: every due date is
      // L&D's): no date is invented, so it is not overdue, not locked, and earns no bonus.
      await dbQuery(
        `UPDATE user_course_assignments SET due_date = NULL, assigned_at = NOW() - INTERVAL '50 days' WHERE user_id = $1 AND course_id = $2`,
        [person.id, c.id],
      );
      row = await rowOf();
      expect(row.dueDate).toBeNull();
      expect(row.earlyBy).toBeNull();
      expect(row.state).not.toBe('overdue');
      expect(row.locked).toBe(false);
      expect(row.points.bonusEligible).toBe(false);

      // A stored date that has not passed is the bonus day too.
      await dbQuery(
        `UPDATE user_course_assignments SET due_date = to_char(${INDIA_TODAY_SQL} + 10, 'YYYY-MM-DD') WHERE user_id = $1 AND course_id = $2`,
        [person.id, c.id],
      );
      row = await rowOf();
      expect(row.earlyBy).toBe(row.dueDate);

      // An Admin-set date that has passed: locked wins over overdue, and no bonus text.
      await dbQuery(
        `UPDATE user_course_assignments SET due_date = to_char(${INDIA_TODAY_SQL} - 3, 'YYYY-MM-DD') WHERE user_id = $1 AND course_id = $2`,
        [person.id, c.id],
      );
      row = await rowOf();
      expect(row).toMatchObject({ state: 'locked', locked: true });
      expect(row.points).toMatchObject({ bonusEligible: false, bonusPoints: 0 });
      expect(row.stage).toMatchObject({ key: 'locked', label: 'Locked' });
    });

    it('another organisation\'s learner never sees the course', async () => {
      const rows = (await learnerB.get('/api/learner/courses').expect(200)).body.courses;
      expect(rows.some((r: { course: { id: number } }) => r.course.id === course.id)).toBe(false);
    });
  });

  describe('streak and learned today (India time, owner 2026-12-08)', () => {
    it('starts at 0 / not today, then counts a lesson done today', async () => {
      const person = await newPerson(adminA, fx.A);
      const agent = await signIn(app, person);
      let dash = (await agent.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.streak).toBe(0);
      expect(dash.learned_today).toBe(false);

      const c = await makeCourse(adminA, { assign: [person.id], lessons: 1 });
      await agent.post(`/api/learner/lessons/${c.lessons[0].publicId}/complete`).expect((r) => {
        if (r.status >= 300) throw new Error(`complete: ${r.status}`);
      });
      dash = (await agent.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.streak).toBe(1);
      expect(dash.learned_today).toBe(true);

      // 23:00 IST yesterday: still a 1-day streak, but not today.
      await dbQuery(
        `UPDATE user_lesson_completions
            SET completed_at = (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - interval '1 hour') AT TIME ZONE 'Asia/Kolkata'
          WHERE user_id = $1`, [person.id]);
      dash = (await agent.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.streak).toBe(1);
      expect(dash.learned_today).toBe(false);

      // 00:20 IST today is the previous day in UTC: it counts as today.
      await dbQuery(
        `UPDATE user_lesson_completions
            SET completed_at = (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') + interval '20 minutes') AT TIME ZONE 'Asia/Kolkata'
          WHERE user_id = $1`, [person.id]);
      dash = (await agent.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.learned_today).toBe(true);
      expect(dash.streak).toBe(1);
    });
  });

  describe('search', () => {
    it('finds the assigned course and never another organisation\'s', async () => {
      const res = (await learnerA.get('/api/learner/search').query({ q: word }).expect(200)).body;
      const names = res.courses.map((c: { name: string }) => c.name);
      expect(names).toContain(`${word} basics`);
      expect(names).not.toContain(`${word} for org B`);
      const hit = res.courses.find((c: { name: string }) => c.name === `${word} basics`);
      expect(hit).toMatchObject({ id: course.publicId, assigned: true });

      const resB = (await learnerB.get('/api/learner/search').query({ q: word }).expect(200)).body;
      expect(resB.courses.map((c: { name: string }) => c.name)).toEqual([`${word} for org B`]);
    });

    it('finds a colleague in the same organisation only', async () => {
      const first = uniq('Zebedee');
      const p = await newPerson(adminA, fx.A, 'learner', { first_name: first });
      const res = (await learnerA.get('/api/learner/search').query({ q: first }).expect(200)).body;
      expect(res.people.map((x: { id: number }) => x.id)).toContain(p.id);
      const resB = (await learnerB.get('/api/learner/search').query({ q: first }).expect(200)).body;
      expect(resB.people).toEqual([]);
    });

    it('finds a community post on the main feed, by its words', async () => {
      const phrase = uniq('Marmalade');
      const post = await learnerA.post('/api/learner/community').send({ type: 'question', title: `${phrase} question`, body: 'How do we do this?', hashtags: ['help'] });
      if (post.status >= 300) throw new Error(`post: ${post.status} ${JSON.stringify(post.body)}`);
      const res = (await learnerA.get('/api/learner/search').query({ q: phrase }).expect(200)).body;
      expect(res.community_enabled).toBe(true);
      expect(res.posts[0].text).toContain(phrase);
      const resB = (await learnerB.get('/api/learner/search').query({ q: phrase }).expect(200)).body;
      expect(resB.posts).toEqual([]);
    });

    it('treats % and _ as plain characters', async () => {
      const res = (await learnerA.get('/api/learner/search').query({ q: '%_' }).expect(200)).body;
      expect(res.courses).toEqual([]);
      expect(res.people).toEqual([]);
    });

    it('refuses a query under two characters, and an admin or a signed-out caller', async () => {
      await learnerA.get('/api/learner/search').query({ q: 'a' }).expect(400);
      await learnerA.get('/api/learner/search').expect(400);
      await adminA.get('/api/learner/search').query({ q: word }).expect(403);
      await anon(app).get('/api/learner/search').query({ q: word }).expect(401);
    });
  });
});

