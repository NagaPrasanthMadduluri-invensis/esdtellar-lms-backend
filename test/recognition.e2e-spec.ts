/**
 * Recognition: badges and the leaderboard's privacy controls (CONTEXT.md,
 * leaderboard privacy 0064): a learner who opts out keeps their points but
 * leaves the ranks; an organization that switches the board off gets 403.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent, type Person } from './helpers';
import { makeCourse } from './support/4';

type PointRow = { type: string; points: number; date: string };

describe('recognition', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let star: Person;
  let starAgent: Agent;
  let peer: Agent;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    star = await newPerson(adminA, fx.A);
    const peerP = await newPerson(adminA, fx.A);
    const course = await makeCourse(adminA, { assign: [star.id, peerP.id] });
    starAgent = await signIn(app, star);
    peer = await signIn(app, peerP);
    await starAgent.post(`/api/learner/lessons/${course.lessons[0].publicId}/complete`).expect(200);
  });
  afterAll(async () => {
    await dbQuery('UPDATE organizations SET leaderboard_enabled = 1 WHERE id = $1', [fx.A.id]).catch(() => undefined);
    await app.close();
  });

  it('lists the badge catalogue with what the learner has earned (stored awards)', async () => {
    const r = await starAgent.get('/api/learner/badges').expect(200);
    const first = r.body.badges.find((b: { id: string }) => b.id === 'first_steps');
    expect(first).toEqual(expect.objectContaining({ earned: true, earnedAt: expect.any(String) }));
    const stored = await dbQuery('SELECT badge_key FROM user_badges WHERE user_id = $1', [star.id]);
    expect(stored.map((s) => s.badge_key)).toContain('first_steps');
    expect(r.body).toHaveProperty('next');

    const fresh = await signIn(app, await newPerson(adminA, fx.A));
    const none = await fresh.get('/api/learner/badges').expect(200);
    expect(none.body.badges.every((b: { earned: boolean }) => !b.earned)).toBe(true);
    await adminA.get('/api/learner/badges').expect(403);
  });

  it('the leaderboard Badges figure is the number of EARNED badges, apart from assessments passed', async () => {
    const holder = await newPerson(adminA, fx.A);
    // Three stored awards, no assessment attempts at all.
    for (const key of ['e2e_badge_a', 'e2e_badge_b', 'e2e_badge_c']) {
      await dbQuery('INSERT INTO user_badges (organization_id, user_id, badge_key) VALUES ($1, $2, $3)', [fx.A.id, holder.id, key]);
    }
    const r = await peer.get('/api/learner/leaderboard').expect(200);
    const row = r.body.allLearners.find((l: { id: number }) => l.id === holder.id);
    expect(row).toBeDefined();
    expect(row.badges).toBe(3);
    // Independent of passes: this learner has made no assessment attempt.
    expect(await dbQuery('SELECT 1 FROM user_assessment_attempts WHERE user_id = $1', [holder.id])).toHaveLength(0);
    // A learner with no awards shows none.
    const star0 = r.body.allLearners.find((l: { id: number }) => l.id === star.id);
    const [{ n }] = await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM user_badges WHERE user_id = $1', [star.id]);
    expect(star0.badges).toBe(n);
  });

  it('ranks a learner on the board with their points, by public name only', async () => {
    const r = await peer.get('/api/learner/leaderboard').expect(200);
    const row = r.body.allLearners.find((l: { id: number }) => l.id === star.id);
    expect(row).toBeDefined();
    expect(row.allTimePoints).toBeGreaterThanOrEqual(100);
    // Default name display is first name + last initial ("Temp" -> "T.").
    expect(row.name).toBe(`${star.firstName} T.`);
    expect(r.body.pointRules.length).toBeGreaterThan(0);
  });

  it('opting out keeps the points but drops the learner from every rank', async () => {
    await starAgent.patch('/api/auth/profile').send({ leaderboard_hidden: true }).expect((x) => expect(x.status).toBeLessThan(300));
    const [u] = await dbQuery('SELECT leaderboard_hidden FROM users WHERE id = $1', [star.id]);
    expect(Boolean(u.leaderboard_hidden)).toBe(true);

    const own = await starAgent.get('/api/learner/leaderboard').expect(200);
    expect(own.body.allLearners.map((l: { id: number }) => l.id)).not.toContain(star.id);
    expect(own.body.byMonth.map((l: { id: number }) => l.id)).not.toContain(star.id);
    expect(own.body.privacy.you).toEqual(expect.objectContaining({ hidden: true }));
    expect(own.body.privacy.you.allTimePoints).toBeGreaterThanOrEqual(100);

    const other = await peer.get('/api/learner/leaderboard').expect(200);
    expect(other.body.allLearners.map((l: { id: number }) => l.id)).not.toContain(star.id);
    expect(other.body.privacy.hiddenCount).toBeGreaterThanOrEqual(1);
    // Ranks are contiguous: no gap points at the hidden learner.
    const ranks = other.body.allLearners.map((l: { allTimeRank: number }) => l.allTimeRank);
    expect(ranks).toEqual(ranks.map((_: number, i: number) => i + 1));

    const ach = await starAgent.get('/api/learner/achievements').expect(200);
    expect(ach.body.summary.points).toBeGreaterThanOrEqual(100);
    expect(ach.body.summary.leaderboardHidden).toBe(true);
    expect(ach.body.summary.rank ?? null).toBeNull();

    await starAgent.patch('/api/auth/profile').send({ leaderboard_hidden: false }).expect((x) => expect(x.status).toBeLessThan(300));
    const back = await peer.get('/api/learner/leaderboard').expect(200);
    expect(back.body.allLearners.map((l: { id: number }) => l.id)).toContain(star.id);
  });

  it('the organization switch off makes the learner leaderboard 403 while points still accrue', async () => {
    await adminA.patch('/api/admin/organization').send({ leaderboard_enabled: false }).expect((x) => expect(x.status).toBeLessThan(300));
    try {
      const r = await peer.get('/api/learner/leaderboard');
      expect(r.status).toBe(403);
      expect(r.body.message).toMatch(/turned off/i);
      const dash = await starAgent.get('/api/learner/dashboard').expect(200);
      expect(dash.body.cohort_leaderboard).toBeNull();
      const ach = await starAgent.get('/api/learner/achievements').expect(200);
      expect(ach.body.summary.points).toBeGreaterThanOrEqual(100);
      expect(ach.body.summary.leaderboardEnabled).toBe(false);
    } finally {
      await adminA.patch('/api/admin/organization').send({ leaderboard_enabled: true }).expect((x) => expect(x.status).toBeLessThan(300));
    }
    await peer.get('/api/learner/leaderboard').expect(200);
  });

  it('the board never shows another organization\'s learners', async () => {
    const b = await signIn(app, fx.B.learner);
    const r = await b.get('/api/learner/leaderboard').expect(200);
    expect(r.body.allLearners.map((l: { id: number }) => l.id)).not.toContain(star.id);
  });
  describe('course completion points need a pass when the course has a Live assessment', () => {
    /** A one-lesson course assigned to a fresh learner, optionally with a Live one-question assessment. */
    async function setup(live: boolean) {
      const p = await newPerson(adminA, fx.A);
      const me = await signIn(app, p);
      const c = await makeCourse(adminA, { assign: [p.id], lessons: 1 });
      let pub = '';
      let q: { id: number; options: { id: number; option_text: string }[] } | undefined;
      let assessmentId = 0;
      if (live) {
        const a = await adminA.post(`/api/admin/courses/${c.id}/assessments`).send({ title: 'Gate', passing_score: 60 }).expect(201);
        assessmentId = a.body.assessment.id;
        const qq = await adminA.post(`/api/admin/assessments/${assessmentId}/questions`).send({ question_text: 'Two?', question_type: 'mcq', options: [{ option_text: 'Right', is_correct: true }, { option_text: 'Wrong' }] }).expect(201);
        q = qq.body.question;
        await adminA.post(`/api/admin/assessments/${assessmentId}/attach`).expect(200);
        [{ public_id: pub }] = await dbQuery('SELECT public_id FROM assessments WHERE id = $1', [assessmentId]);
      }
      await me.post(`/api/learner/lessons/${c.lessons[0].publicId}/complete`).expect(200);
      const attempt = (option: string) => me.post(`/api/learner/assessments/${pub}/attempt`).send({ answers: [{ question_id: q!.id, selected_option_id: q!.options.find((o) => o.option_text === option)!.id }] }).expect(200);
      const history = async () => ((await me.get('/api/learner/achievements').expect(200)).body.pointsHistory as PointRow[]);
      const rule = async (type: string) => (await history()).filter((h) => h.type === type);
      return { p, me, c, attempt, history, rule };
    }

    it('pays course_completed and finished_early at once when there is no live assessment', async () => {
      const { rule } = await setup(false);
      expect(await rule('course_completed')).toEqual([expect.objectContaining({ points: 100 })]);
      expect(await rule('finished_early')).toEqual([expect.objectContaining({ points: 75 })]);
    });

    it('pays nothing for completion while a live assessment is untried or only failed', async () => {
      const { me, rule, attempt } = await setup(true);
      expect(await rule('course_completed')).toHaveLength(0);
      expect(await rule('finished_early')).toHaveLength(0);
      const own = await me.get('/api/learner/leaderboard').expect(200);
      expect(own.body.me.allTimePoints).toBeLessThan(100);

      await attempt('Wrong');
      expect(await rule('course_completed')).toHaveLength(0);
      expect(await rule('finished_early')).toHaveLength(0);
      expect(await rule('assessment_passed')).toHaveLength(0);
    });

    it('pays on the first pass, dated at the pass, and tests finished early against that moment', async () => {
      const { p, c, rule, attempt } = await setup(true);
      // Lessons done 10 days ago, assigned 46 days ago: early by the lessons alone (36 days), not by the pass (46 days).
      await dbQuery("UPDATE user_course_assignments SET assigned_at = NOW() - INTERVAL '46 days' WHERE user_id = $1 AND course_id = $2", [p.id, c.id]);
      await dbQuery("UPDATE user_lesson_completions SET completed_at = NOW() - INTERVAL '10 days' WHERE user_id = $1 AND lesson_id = $2", [p.id, c.lessons[0].id]);
      await attempt('Wrong');
      expect(await rule('course_completed')).toHaveLength(0);
      expect(await rule('finished_early')).toHaveLength(0);

      await attempt('Right');
      // From EARLY_BONUS_STORED_FROM "early" is tested against the STORED due date.
      // A past date would lock the attempt, so move it behind the pass afterwards:
      // points are read live, so the pass (today) is now after the due date.
      await dbQuery("UPDATE user_course_assignments SET due_date = to_char(NOW() - INTERVAL '2 days', 'YYYY-MM-DD') WHERE user_id = $1 AND course_id = $2", [p.id, c.id]);
      const done = await rule('course_completed');
      expect(done).toEqual([expect.objectContaining({ points: 100 })]);
      const [{ d }] = await dbQuery<{ d: string }>("SELECT to_char(MIN(submitted_at), 'YYYY-MM-DD') AS d FROM user_assessment_attempts WHERE user_id = $1 AND is_passed = 1", [p.id]);
      const [{ l }] = await dbQuery<{ l: string }>("SELECT to_char(completed_at, 'YYYY-MM-DD') AS l FROM user_lesson_completions WHERE user_id = $1 AND lesson_id = $2", [p.id, c.lessons[0].id]);
      expect(d).not.toBe(l);
      // Dated at the pass (today), not at the last lesson 10 days ago: compare through the day the history prints.
      const passRow = await rule('perfect_score');
      expect(passRow).toHaveLength(1);
      expect(done[0].date).toBe(passRow[0].date);
      expect(await rule('finished_early')).toHaveLength(0);
    });
  });
});
