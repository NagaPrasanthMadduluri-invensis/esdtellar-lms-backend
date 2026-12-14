/**
 * Learner audit features and fixes (2026-12-14, migrations 0128-0131).
 *
 *   GET    /api/learner/lessons/:lessonId/notes
 *   POST   /api/learner/lessons/:lessonId/notes
 *   PATCH  /api/learner/notes/:noteId
 *   DELETE /api/learner/notes/:noteId
 *   GET    /api/learner/courses/:courseId/notes
 *   GET    /api/learner/saved
 *   PUT    /api/learner/saved/:courseId
 *   DELETE /api/learner/saved/:courseId
 *   GET    /api/learner/external-learning
 *   POST   /api/learner/external-learning
 *   PATCH  /api/learner/external-learning/:id
 *   DELETE /api/learner/external-learning/:id
 *   POST   /api/learner/community/:postId/report
 *   POST   /api/learner/community/replies/:replyId/report
 *   GET    /api/admin/community/reports
 *   PATCH  /api/admin/community/reports/:id
 *
 * Plus the fixes: external minutes in every hours view and the streak, the
 * tutor's privacy facts, the points rules, the next badge's own progress,
 * path percent terms and minutes left, course minutes, the early bonus.
 */
import type { INestApplicationContext } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';

import configuration from '@/config/configuration';
import { DatabaseModule } from '@/database/database.module';
import { RetentionModule } from '@/modules/retention/retention.module';
import { RetentionRepository } from '@/modules/retention/retention.repository';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, TEST_DUE, uniq, type Agent, type Person } from './helpers';
import { assign, buildCourse, eventually, type BuiltCourse } from './support/2';
import { makeCourse } from './support/3';
import { tag } from './support/5';

/** Today's India day, computed the way the server does. */
const indiaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('Learner audit features (notes, saved, learning elsewhere, reports) and fixes', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let person: Person;
  let me: Agent;
  let other: Person;
  let otherAgent: Agent;
  let course: BuiltCourse;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    person = await newPerson(adminA, fx.A);
    other = await newPerson(adminA, fx.A);
    me = await signIn(app, person);
    otherAgent = await signIn(app, other);
    course = await buildCourse(adminA, { lessons: 3 });
    await assign(adminA, course.id, [person.id]);
  });
  afterAll(async () => {
    await app.close();
  });

  /* ───────────────────────── Lesson notes ───────────────────────── */
  describe('lesson notes', () => {
    it('create, list newest first, edit, list by course in lesson order, delete', async () => {
      const [l1, l2] = course.lessonIds;
      const [lesson2] = await dbQuery<{ public_id: string }>('SELECT public_id FROM lessons WHERE id = $1', [l2]);
      const a = await me.post(`/api/learner/lessons/${l1}/notes`).send({ body: '  First idea  ' }).expect(201);
      expect(a.body.note).toEqual(expect.objectContaining({ lesson_id: l1, body: 'First idea', video_seconds: null }));
      const b = await me.post(`/api/learner/lessons/${l1}/notes`).send({ body: 'At 1:05', video_seconds: 65 }).expect(201);
      // The public id works like the other learner lesson routes.
      await me.post(`/api/learner/lessons/${lesson2.public_id}/notes`).send({ body: 'Second lesson note' }).expect(201);

      const list = await me.get(`/api/learner/lessons/${l1}/notes`).expect(200);
      expect(list.body.notes.map((n: { id: number }) => n.id)).toEqual([b.body.note.id, a.body.note.id]);

      const edited = await me.patch(`/api/learner/notes/${a.body.note.id}`).send({ body: 'First idea, edited' }).expect(200);
      expect(edited.body.note.body).toBe('First idea, edited');

      const byCourse = await me.get(`/api/learner/courses/${course.publicId}/notes`).expect(200);
      expect(byCourse.body.course).toEqual({ id: course.id, name: course.name });
      expect(byCourse.body.notes.map((n: { lesson_order: number }) => n.lesson_order)).toEqual([1, 1, 2]);
      expect(byCourse.body.notes[0]).toEqual(expect.objectContaining({ lesson_title: 'Lesson 1', video_seconds: 65 }));

      await me.delete(`/api/learner/notes/${b.body.note.id}`).expect(204);
      expect((await me.get(`/api/learner/lessons/${l1}/notes`).expect(200)).body.notes).toHaveLength(1);
    });

    it('private: another learner cannot read, edit or delete them; an unassigned lesson is 404; bad input is refused', async () => {
      const [l1] = course.lessonIds;
      const mine = await me.post(`/api/learner/lessons/${l1}/notes`).send({ body: 'Mine only' }).expect(201);
      await otherAgent.get(`/api/learner/lessons/${l1}/notes`).expect(404);
      await otherAgent.patch(`/api/learner/notes/${mine.body.note.id}`).send({ body: 'x' }).expect(404);
      await otherAgent.delete(`/api/learner/notes/${mine.body.note.id}`).expect(404);
      await otherAgent.get(`/api/learner/courses/${course.id}/notes`).expect(404);
      const empty = await me.post(`/api/learner/lessons/${l1}/notes`).send({ body: '   ' });
      expect(empty.status).toBeGreaterThanOrEqual(400);
      const long = await me.post(`/api/learner/lessons/${l1}/notes`).send({ body: 'x'.repeat(4001) });
      expect(long.status).toBeGreaterThanOrEqual(400);
      // Admins have no route to them; org B cannot reach the lesson.
      await adminB.get(`/api/learner/lessons/${l1}/notes`).expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    });
  });

  /* ───────────────────────── Saved for later ───────────────────────── */
  describe('saved for later', () => {
    it('save a catalogue course, list it in the catalogue card shape, is_saved on the catalogue, unsave', async () => {
      const open = await makeCourse(adminA, { selfEnrol: true });
      const closed = await makeCourse(adminA, { selfEnrol: false });
      const put = await me.put(`/api/learner/saved/${open.publicId}`).expect(200);
      expect(put.body).toEqual({ saved: true, saved_at: expect.any(String) });
      // Saving twice keeps the first time.
      const again = await me.put(`/api/learner/saved/${open.id}`).expect(200);
      expect(again.body.saved_at).toBe(put.body.saved_at);
      // Not in the catalogue: 404.
      await me.put(`/api/learner/saved/${closed.id}`).expect(404);

      const list = await me.get('/api/learner/saved').expect(200);
      const item = list.body.items.find((i: { course_id: number }) => i.course_id === open.id);
      expect(item).toEqual(expect.objectContaining({ public_id: open.publicId, saved_at: put.body.saved_at }));
      expect(item.course).toEqual(expect.objectContaining({ id: open.id, name: open.name, is_saved: true, enrol_action: 'enrol' }));

      const cat = await me.get('/api/learner/catalogue').expect(200);
      expect(cat.body.courses.find((c: { id: number }) => c.id === open.id).is_saved).toBe(true);
      // Someone else's catalogue does not see my save.
      const theirs = await otherAgent.get('/api/learner/catalogue').expect(200);
      expect(theirs.body.courses.find((c: { id: number }) => c.id === open.id).is_saved).toBe(false);

      // Enrolling keeps the saved row.
      await me.post(`/api/learner/catalogue/courses/${open.id}/enrol`).expect(200);
      const after = await me.get('/api/learner/saved').expect(200);
      expect(after.body.items.find((i: { course_id: number }) => i.course_id === open.id).course.is_enrolled).toBe(true);

      await me.delete(`/api/learner/saved/${open.id}`).expect(204);
      expect((await me.get('/api/learner/saved').expect(200)).body.items.some((i: { course_id: number }) => i.course_id === open.id)).toBe(false);
    });
  });

  /* ───────────────────────── Learning done elsewhere ───────────────────────── */
  describe('learning done elsewhere', () => {
    let learner: Person;
    let agent: Agent;
    beforeAll(async () => {
      learner = await newPerson(adminA, fx.A);
      agent = await signIn(app, learner);
    });

    it('validates: minutes 5..480, http(s) url, not in the future, at most 365 days back', async () => {
      const today = indiaToday();
      const base = { title: 'A book', kind: 'book', minutes: 60, completed_on: today };
      const bad = [
        { ...base, minutes: 4 },
        { ...base, minutes: 481 },
        { ...base, kind: 'film' },
        { ...base, url: 'javascript:alert(1)' },
        { ...base, completed_on: addDays(today, 1) },
        { ...base, completed_on: addDays(today, -366) },
        { ...base, completed_on: '2026-02-30' },
        { ...base, title: '' },
      ];
      for (const body of bad) {
        const r = await agent.post('/api/learner/external-learning').send(body);
        expect([400, 422]).toContain(r.status);
      }
      await agent.post('/api/learner/external-learning').send({ ...base, completed_on: addDays(today, -365) }).expect(201);
    });

    it('CRUD, and the minutes count in the weekly goal, learning hours, the streak, progress range and the admin record', async () => {
      const today = indiaToday();
      const before = (await agent.get('/api/learner/goal').expect(200)).body.weekly_goal.minutes_this_week;
      const created = await agent.post('/api/learner/external-learning').send({
        title: 'Leadership conference', kind: 'event', provider: 'Acme', url: 'https://example.test/conf', minutes: 90, completed_on: today, note: 'Day one',
      }).expect(201);
      expect(created.body.item).toEqual(expect.objectContaining({
        title: 'Leadership conference', kind: 'event', provider: 'Acme', url: 'https://example.test/conf', minutes: 90, completed_on: today, note: 'Day one',
      }));
      const list = await agent.get('/api/learner/external-learning').expect(200);
      expect(list.body.limits).toEqual({ max_minutes_per_item: 480, max_days_back: 365 });
      expect(list.body.items[0].id).toBe(created.body.item.id);

      const patched = await agent.patch(`/api/learner/external-learning/${created.body.item.id}`).send({ minutes: 120, provider: '' }).expect(200);
      expect(patched.body.item).toEqual(expect.objectContaining({ minutes: 120, provider: null, title: 'Leadership conference' }));
      await otherAgent.patch(`/api/learner/external-learning/${created.body.item.id}`).send({ minutes: 30 }).expect(404);

      const goal = (await agent.get('/api/learner/goal').expect(200)).body.weekly_goal;
      expect(goal.minutes_this_week - before).toBe(120);

      const hours = (await agent.get('/api/learner/learning-hours').expect(200)).body;
      expect(hours.kindLabels.external).toBe('Learning done elsewhere');
      expect(hours.summary.thisMonth).toBeGreaterThanOrEqual(2);
      const lastWeek = hours.hoursByPeriod.weekly[hours.hoursByPeriod.weekly.length - 1];
      expect(lastWeek.external).toBe(2);

      const range = (await agent.get(`/api/learner/progress/range?from=${today}&to=${today}`).expect(200)).body;
      expect(range.hours.byKind.external).toBe(120);
      expect(range.tiles.learningMinutes).toBeGreaterThanOrEqual(120);
      expect(range.streak.learnedToday).toBe(true);

      const dash = (await agent.get('/api/learner/dashboard').expect(200)).body;
      expect(JSON.stringify(dash)).toBeTruthy();

      const record = (await adminA.get(`/api/admin/users/${learner.id}`).expect(200)).body;
      expect(record.external_learning[0]).toEqual(expect.objectContaining({ title: 'Leadership conference', minutes: 120, self_reported: true }));
      expect(record.summary.externalLearningMinutes).toBeGreaterThanOrEqual(120);

      await agent.delete(`/api/learner/external-learning/${created.body.item.id}`).expect(204);
      await agent.delete(`/api/learner/external-learning/${created.body.item.id}`).expect(404);
      const goal2 = (await agent.get('/api/learner/goal').expect(200)).body.weekly_goal;
      expect(goal2.minutes_this_week).toBe(before);
    });
  });

  /* ───────────────────────── Community reports ───────────────────────── */
  describe('community reports', () => {
    it('report a post and a reply, once each; never your own; admins list, are notified, and resolve', async () => {
      const author = await signIn(app, fx.A.learner);
      const post = await author.post('/api/learner/community').send({ type: 'question', title: uniq('Reportable'), hashtags: [tag()] }).expect(201);
      const postId = post.body.post.id as string;
      await me.post(`/api/learner/community/${postId}/replies`).send({ body: 'A reply to report later' }).expect(201);
      const [reply] = await dbQuery<{ id: number }>(
        'SELECT r.id FROM community_replies r JOIN community_posts p ON p.id = r.post_id WHERE p.public_id = $1 AND r.user_id = $2',
        [postId, person.id],
      );

      // Own post / own reply: 400.
      await author.post(`/api/learner/community/${postId}/report`).send({ reason: 'spam' }).expect(400);
      await me.post(`/api/learner/community/replies/${reply.id}/report`).send({ reason: 'spam' }).expect(400);
      // Bad reason.
      const bad = await me.post(`/api/learner/community/${postId}/report`).send({ reason: 'boring' });
      expect([400, 422]).toContain(bad.status);

      const r1 = await me.post(`/api/learner/community/${postId}/report`).send({ reason: 'offensive', details: 'Rude' }).expect(200);
      expect(r1.body).toEqual({ reported: true });
      await me.post(`/api/learner/community/${postId}/report`).send({ reason: 'spam' }).expect(200);
      const rows = await dbQuery('SELECT id FROM community_reports WHERE reporter_id = $1 AND reply_id IS NULL', [person.id]);
      expect(rows).toHaveLength(1);
      await author.post(`/api/learner/community/replies/${reply.id}/report`).send({ reason: 'harassment' }).expect(200);

      // Every moderator gets the bell notice.
      const notes = await eventually(
        () => dbQuery("SELECT title, link FROM notifications WHERE user_id = $1 AND type = 'community_post_reported' ORDER BY id DESC", [fx.A.admin.id]),
        (r) => r.length > 0,
      );
      expect(notes[0]).toEqual({ title: 'A community post was reported', link: '/admin/community?tab=reports' });

      // Learners cannot read the reports; another org sees none of them.
      await me.get('/api/admin/community/reports').expect(403);
      const listB = await adminB.get('/api/admin/community/reports').expect(200);
      expect(listB.body.reports.some((r: { post_id: string }) => r.post_id === postId)).toBe(false);

      const list = await adminA.get('/api/admin/community/reports?status=open').expect(200);
      const postReport = list.body.reports.find((r: { post_id: string; reply_id: number | null }) => r.post_id === postId && r.reply_id === null);
      expect(postReport).toEqual(expect.objectContaining({
        reason: 'offensive', details: 'Rude', status: 'open',
        reporter: { id: person.id, name: expect.any(String) },
        author: { id: fx.A.learner.id, name: expect.any(String) },
        post_excerpt: expect.stringContaining('Reportable'),
      }));
      const replyReport = list.body.reports.find((r: { reply_id: number | null }) => r.reply_id === reply.id);
      expect(replyReport.post_excerpt).toBe('A reply to report later');

      // Keep the post; remove the reply.
      await adminA.patch(`/api/admin/community/reports/${postReport.id}`).send({ status: 'resolved', action: 'kept' }).expect(200);
      const removed = await adminA.patch(`/api/admin/community/reports/${replyReport.id}`).send({ status: 'resolved', action: 'removed' }).expect(200);
      expect(removed.body).toEqual(expect.objectContaining({ resolved: true, action: 'removed' }));
      await adminA.patch(`/api/admin/community/reports/${replyReport.id}`).send({ status: 'resolved', action: 'kept' }).expect(400);
      const [gone] = await dbQuery('SELECT deleted_at FROM community_replies WHERE id = $1', [reply.id]);
      expect(gone.deleted_at).not.toBeNull();
      const resolved = await adminA.get('/api/admin/community/reports?status=resolved').expect(200);
      expect(resolved.body.reports.find((r: { id: number }) => r.id === replyReport.id)).toEqual(expect.objectContaining({ action: 'removed', target_removed: true }));
      // A new report after resolution is allowed again.
      await me.post(`/api/learner/community/${postId}/report`).send({ reason: 'spam' }).expect(200);
    });
  });

  /* ───────────────────────── My data and erase ───────────────────────── */
  describe('my data and retention', () => {
    it('My data counts and exports notes, saved courses, learning elsewhere and reports; erase deletes them', async () => {
      const p = await newPerson(adminA, fx.A);
      const agent = await signIn(app, p);
      const c = await buildCourse(adminA, { lessons: 1 });
      await assign(adminA, c.id, [p.id]);
      await agent.post(`/api/learner/lessons/${c.lessonIds[0]}/notes`).send({ body: 'Export me' }).expect(201);
      const open = await makeCourse(adminA, { selfEnrol: true });
      await agent.put(`/api/learner/saved/${open.id}`).expect(200);
      await agent.post('/api/learner/external-learning').send({ title: 'Podcast', kind: 'podcast', minutes: 30, completed_on: indiaToday() }).expect(201);

      const summary = (await agent.get('/api/my-data').expect(200)).body;
      expect(summary.counts).toEqual(expect.objectContaining({ lesson_notes: 1, saved_courses: 1, external_learning: 1, community_reports: 0, learning_path_badges: 0 }));
      const exp = (await agent.get('/api/my-data/export').expect(200)).body;
      expect(exp.learning.lesson_notes[0]).toEqual(expect.objectContaining({ body: 'Export me', course_name: c.name }));
      expect(exp.learning.saved_courses[0].course_name).toBe(open.name);
      expect(exp.learning.external_learning[0]).toEqual(expect.objectContaining({ title: 'Podcast', minutes: 30 }));
      expect(exp.community.reports).toEqual([]);

      const mod = await Test.createTestingModule({
        imports: [ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env', load: [configuration], cache: true }), DatabaseModule, RetentionModule],
      }).compile();
      const worker: INestApplicationContext = await mod.init();
      try {
        const repo = worker.get(RetentionRepository, { strict: false });
        await adminA.patch(`/api/admin/users/${p.id}`).send({ is_active: false }).expect((r) => expect(r.status).toBeLessThan(300));
        await repo.anonymizeUser(p.id);
      } finally {
        await worker.close();
      }
      for (const table of ['lesson_notes', 'saved_courses', 'external_learning']) {
        expect(await dbQuery(`SELECT 1 FROM ${table} WHERE user_id = $1`, [p.id])).toHaveLength(0);
      }
    });
  });

  /* ───────────────────────── Fixes ───────────────────────── */
  describe('fixes from the audit', () => {
    it('AI tutor status carries the privacy facts', async () => {
      const s = await me.get(`/api/learner/ai/tutor/lessons/${course.lessonIds[0]}/status`).expect(200);
      // Retention is off in the test environment, so nothing is deleted automatically.
      expect(s.body.privacy).toEqual({ retention_days: null, admins_can_read: false, learner_can_delete: true });
    });

    it('How you earn points lists top score and the learning path bonus', async () => {
      await adminA.post('/api/admin/journeys').send({ title: uniq('Bonus path'), badge_label: 'Bonus', points_bonus: 100 }).expect(201);
      const lb = (await me.get('/api/learner/leaderboard').expect(200)).body;
      const keys = lb.pointRules.map((r: { key: string }) => r.key);
      expect(keys).toEqual(expect.arrayContaining(['top_score', 'journey_completed']));
      expect(lb.pointRules.find((r: { key: string }) => r.key === 'top_score').points).toEqual(expect.any(Number));
      const path = lb.pointRules.find((r: { key: string }) => r.key === 'journey_completed');
      expect(path.pointsMin).toEqual(expect.any(Number));
      expect(path.pointsMax).toBeGreaterThanOrEqual(100);
      expect(path.points === null || path.points === path.pointsMin).toBe(true);
    });

    it('next badge: no progress when nothing counts; progress measures the badge it names', async () => {
      const fresh = await newPerson(adminA, fx.A);
      const agent = await signIn(app, fresh);
      const a = (await agent.get('/api/learner/achievements').expect(200)).body;
      expect(a.nextBadge.progress).toBeNull();
      expect(a.summary).toEqual(expect.objectContaining({ rankBasis: 'all_time' }));
      // One course done: the next badge is the course-count one, measured in courses.
      const c = await buildCourse(adminA, { lessons: 1 });
      await assign(adminA, c.id, [fresh.id]);
      await agent.post(`/api/learner/lessons/${c.lessonIds[0]}/complete`).expect(200);
      const b = (await agent.get('/api/learner/achievements').expect(200)).body;
      // The next badge is a counting one now under way (courses or points,
      // whichever is further along), never the score or early-finish badge.
      expect(['committed_learner', 'high_flyer']).toContain(b.nextBadge.id);
      expect(b.nextBadge.progress).toEqual(expect.objectContaining({ current: expect.any(Number), target: expect.any(Number) }));
      expect(b.nextBadge.progress.current).toBeGreaterThan(0);
      if (b.nextBadge.id === 'committed_learner') {
        expect(b.nextBadge.progress).toEqual({ current: 1, target: 3, pct: 33, unit: 'courses' });
        expect(b.nextBadge.progress.pct).toBeGreaterThanOrEqual(33);
      } else {
        // Points are further along than 1 of 3 courses.
        expect(b.nextBadge.progress.current / b.nextBadge.progress.target).toBeGreaterThan(1 / 3);
        expect(b.nextBadge.progress.unit).toBe('points');
      }
      const listed = (await agent.get('/api/learner/badges').expect(200)).body;
      expect(listed.next.id).toBe(b.nextBadge.id);
      expect(listed.next.progress).toEqual(b.nextBadge.progress);
    });

    it('learning paths: percent is the required-courses rule, with its terms and minutes left', async () => {
      const p = await newPerson(adminA, fx.A);
      const agent = await signIn(app, p);
      const c1 = await buildCourse(adminA, { lessons: 2 });
      const c2 = await buildCourse(adminA, { lessons: 1 });
      const c3 = await buildCourse(adminA, { lessons: 1 });
      const j = await adminA.post('/api/admin/journeys').send({ title: uniq('Path'), badge_label: 'P', points_bonus: 50 }).expect(201);
      const jid = Number(j.body.journey.id);
      await adminA.put(`/api/admin/journeys/${jid}/courses`).send({ courses: [
        { course_id: c1.id, is_required: true }, { course_id: c2.id, is_required: true }, { course_id: c3.id, is_required: false },
      ] }).expect(200);
      await adminA.post(`/api/admin/journeys/${jid}/assign`).send({ user_ids: [p.id], due_date: TEST_DUE() }).expect((r) => expect(r.status).toBeLessThan(300));
      for (const l of c1.lessonIds) await agent.post(`/api/learner/lessons/${l}/complete`).expect(200);

      const list = (await agent.get('/api/learner/journeys').expect(200)).body;
      const card = list.journeys.find((x: { id: number }) => Number(x.id) === jid);
      expect(card).toEqual(expect.objectContaining({ percent: 50, percent_rule: 'required_courses', required_count: 2, required_completed_count: 1, minutes_left: 20, required_minutes_left: 10 }));
      const step2 = card.courses.find((s: { course_id: number }) => s.course_id === c2.id);
      expect(step2).toEqual(expect.objectContaining({ remaining: 'lessons', minutes_left: 10, lessons_total: 1, duration_minutes: 10 }));
      expect(card.courses.find((s: { course_id: number }) => s.course_id === c1.id)).toEqual(expect.objectContaining({ remaining: null, minutes_left: 0 }));

      const detail = (await agent.get(`/api/learner/journeys/${jid}`).expect(200)).body.journey;
      expect(detail).toEqual(expect.objectContaining({ percent: 50, percent_rule: 'required_courses', required_count: 2, required_completed_count: 1, minutes_left: 20, required_minutes_left: 10 }));
      expect(detail.courses.find((s: { course_id: number }) => s.course_id === c2.id)).toEqual(expect.objectContaining({ remaining: 'lessons', minutes_left: 10 }));
    });

    it('course minutes: total and remaining are lesson-duration sums over the same lessons; no early bonus after the due date', async () => {
      const p = await newPerson(adminA, fx.A);
      const agent = await signIn(app, p);
      const c = await buildCourse(adminA, { lessons: 3 });
      await assign(adminA, c.id, [p.id]);
      await agent.post(`/api/learner/lessons/${c.lessonIds[0]}/complete`).expect(200);
      // A lesson completed, then made inactive: it must leave both figures.
      await agent.post(`/api/learner/lessons/${c.lessonIds[1]}/complete`).expect(200);
      await dbQuery('UPDATE lessons SET is_active = 0 WHERE id = $1', [c.lessonIds[1]]);

      const rows = (await agent.get('/api/learner/courses').expect(200)).body.courses;
      const row = rows.find((r: { course: { id: number } }) => Number(r.course.id) === c.id);
      expect(row.totalMinutes).toBe(20);
      expect(row.remainingMinutes).toBe(10);
      const detail = (await agent.get(`/api/learner/courses/${c.publicId}`).expect(200)).body;
      expect(detail.enrollment).toEqual(expect.objectContaining({ total_minutes: 20, remaining_minutes: 10 }));
      const shown = detail.modules.flatMap((m: { lessons: { duration_minutes: number }[] }) => m.lessons).reduce((a: number, l: { duration_minutes: number }) => a + Number(l.duration_minutes), 0);
      expect(shown).toBe(20);
      expect(row.earlyBy).toEqual(expect.any(String));

      await dbQuery("UPDATE user_course_assignments SET due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date - 2 WHERE user_id = $1 AND course_id = $2", [p.id, c.id]);
      const late = (await agent.get('/api/learner/courses').expect(200)).body.courses.find((r: { course: { id: number } }) => Number(r.course.id) === c.id);
      expect(late.earlyBy).toBeNull();
      expect(late.points.bonusEligible).toBe(false);
      const lateDetail = (await agent.get(`/api/learner/courses/${c.publicId}`).expect(200)).body;
      expect(lateDetail.enrollment.early_by).toBeNull();
    });
  });
});
