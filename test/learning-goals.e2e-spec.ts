/**
 * Learning goals (0099).
 *
 * - The organisation's yearly hours goal: set by a tenant admin through
 *   PATCH /api/admin/organization, and every monthly goal (Home, My Progress,
 *   Learning Hours, Team Learning, admin learning hours) becomes it / 12.
 * - The learner's own weekly goal: GET/PUT /api/learner/goal, personal.
 * - The manager on /api/auth/profile, for "Share with my manager".
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, type Agent } from './helpers';
import { makeCourse } from './support/6';

describe('learning goals', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let learnerA: Agent;
  let learnerB: Agent;
  let managerA: Agent;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    learnerA = await signIn(app, fx.A.learner);
    learnerB = await signIn(app, fx.B.learner);
    managerA = await signIn(app, fx.A.manager);
  });
  afterAll(async () => {
    await dbQuery('UPDATE organizations SET yearly_hours_goal = NULL WHERE id = ANY($1)', [[fx.A.id, fx.B.id]]);
    await dbQuery('UPDATE users SET weekly_goal_minutes = NULL WHERE id = ANY($1)', [[fx.A.learner.id, fx.B.learner.id]]);
    await app.close();
  });

  describe('organisation yearly goal', () => {
    it('defaults to 120 h a year (10 h a month) when never set', async () => {
      const org = (await adminA.get('/api/admin/organization').expect(200)).body.organization;
      expect(org.yearly_hours_goal).toBeNull();
      expect(org.effective_yearly_hours_goal).toBe(120);
      expect(org.monthly_hours_goal).toBe(10);
      expect(org.goal_year).toBe(new Date().getFullYear());
    });

    it('an admin sets it, and every learner screen measures against it / 12', async () => {
      const res = await adminA.patch('/api/admin/organization').send({ yearly_hours_goal: 240 }).expect(200);
      expect(res.body.organization.yearly_hours_goal).toBe(240);
      expect(res.body.organization.monthly_hours_goal).toBe(20);

      const dash = (await learnerA.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.stats.hours_goal).toBe(20);
      expect(dash.stats.yearly_hours_goal).toBe(240);

      const progress = (await learnerA.get('/api/learner/progress').expect(200)).body;
      expect(progress.learningHours.goal).toBe(20);
      expect(progress.learningHours.yearlyGoal).toBe(240);

      const hours = (await learnerA.get('/api/learner/learning-hours').expect(200)).body;
      expect(hours.summary.goal).toBe(20);
      expect(hours.summary.yearlyGoal).toBe(240);

      const team = (await managerA.get('/api/learner/team').expect(200)).body;
      expect(team.summary.monthlyHoursGoal).toBe(20);

      const goal = (await learnerA.get('/api/learner/goal').expect(200)).body;
      expect(goal.organization_goal).toEqual({
        yearly: 240, monthly: 20, year: new Date().getFullYear(), is_set: true, weekly_pace_minutes: 315,
      });
    });

    it('does not leak to another organisation', async () => {
      const org = (await adminB.get('/api/admin/organization').expect(200)).body.organization;
      expect(org.effective_yearly_hours_goal).toBe(120);
      const dash = (await learnerB.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.stats.hours_goal).toBe(10);
    });

    it('refuses a non-whole or out-of-range value, and null clears it', async () => {
      await adminA.patch('/api/admin/organization').send({ yearly_hours_goal: 0 }).expect(400);
      await adminA.patch('/api/admin/organization').send({ yearly_hours_goal: 12.5 }).expect(400);
      await adminA.patch('/api/admin/organization').send({ yearly_hours_goal: 5000 }).expect(400);
      const res = await adminA.patch('/api/admin/organization').send({ yearly_hours_goal: null }).expect(200);
      expect(res.body.organization.yearly_hours_goal).toBeNull();
      expect(res.body.organization.monthly_hours_goal).toBe(10);
    });

    it('a learner cannot set it', async () => {
      await learnerA.patch('/api/admin/organization').send({ yearly_hours_goal: 50 }).expect(403);
    });
  });

  describe('personal weekly goal', () => {
    it('starts unset and lists the four choices', async () => {
      const { weekly_goal } = (await learnerA.get('/api/learner/goal').expect(200)).body;
      expect(weekly_goal.goal_minutes).toBeNull();
      expect(weekly_goal.options).toEqual([30, 60, 120, 180]);
      expect(weekly_goal.recommended).toBe(120);
      expect(typeof weekly_goal.minutes_this_week).toBe('number');
    });

    it('sets, rejects an off-list value, and clears with null', async () => {
      const set = (await learnerA.put('/api/learner/goal').send({ minutes: 120 }).expect(200)).body.weekly_goal;
      expect(set.goal_minutes).toBe(120);
      expect(set.remaining_minutes).toBe(Math.max(0, 120 - set.minutes_this_week));

      await learnerA.put('/api/learner/goal').send({ minutes: 45 }).expect(400);
      await learnerA.put('/api/learner/goal').send({}).expect(400);

      const dash = (await learnerA.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.weekly_goal.goal_minutes).toBe(120);

      const cleared = (await learnerA.put('/api/learner/goal').send({ minutes: null }).expect(200)).body.weekly_goal;
      expect(cleared.goal_minutes).toBeNull();
    });

    it('is personal: another learner and another organisation are untouched', async () => {
      await learnerA.put('/api/learner/goal').send({ minutes: 60 }).expect(200);
      const b = (await learnerB.get('/api/learner/goal').expect(200)).body.weekly_goal;
      expect(b.goal_minutes).toBeNull();
      const [row] = await dbQuery('SELECT weekly_goal_minutes FROM users WHERE id = $1', [fx.A.learner2.id]);
      expect(row.weekly_goal_minutes).toBeNull();
    });

    it('is learner-portal only', async () => {
      await adminA.get('/api/learner/goal').expect(403);
      await adminA.put('/api/learner/goal').send({ minutes: 60 }).expect(403);
    });
  });

  describe('organisation pace and this year (owner, 2026-12-08)', () => {
    afterAll(async () => {
      await dbQuery('UPDATE organizations SET yearly_hours_goal = NULL WHERE id = $1', [fx.A.id]);
      await dbQuery('UPDATE users SET weekly_goal_minutes = NULL WHERE id = $1', [fx.A.learner.id]);
    });

    it('makes the pace for 30 h a year (40 min, over 46 working weeks) every learner\'s minimum goal (owner 2026-12-13)', async () => {
      await dbQuery('UPDATE users SET weekly_goal_minutes = NULL WHERE id = $1', [fx.A.learner.id]);
      await adminA.patch('/api/admin/organization').send({ yearly_hours_goal: 30 }).expect(200);
      const { weekly_goal, organization_goal } = (await learnerA.get('/api/learner/goal').expect(200)).body;
      expect(weekly_goal.org_pace_minutes).toBe(40);
      expect(weekly_goal.org_yearly_hours).toBe(30);
      expect(weekly_goal.working_weeks).toBe(46);
      expect(weekly_goal.recommended).toBe(40);
      expect(organization_goal).toMatchObject({ is_set: true, weekly_pace_minutes: 40 });
      // No goal of their own: the organisation pace applies.
      expect(weekly_goal).toMatchObject({ goal_minutes: 40, chosen_minutes: null, goal_source: 'organisation' });
      // Only the pace and goals above it are offered; below is refused.
      expect(weekly_goal.options[0]).toBe(40);
      expect(weekly_goal.options.slice(1).every((m: number) => m > 40)).toBe(true);
      await learnerA.put('/api/learner/goal').send({ minutes: 30 }).expect(400);
      // A learner may aim higher, and that is their goal.
      const up = (await learnerA.put('/api/learner/goal').send({ minutes: 120 }).expect(200)).body.weekly_goal;
      expect(up).toMatchObject({ goal_minutes: 120, chosen_minutes: 120, goal_source: 'learner' });
      // A lower goal saved before the organisation set one is lifted to the pace.
      await dbQuery('UPDATE users SET weekly_goal_minutes = 30 WHERE id = $1', [fx.A.learner.id]);
      const lifted = (await learnerA.get('/api/learner/goal').expect(200)).body.weekly_goal;
      expect(lifted).toMatchObject({ goal_minutes: 40, chosen_minutes: 30, goal_source: 'organisation' });
      const set = (await learnerA.put('/api/learner/goal').send({ minutes: 40 }).expect(200)).body.weekly_goal;
      expect(set.goal_minutes).toBe(40);
      // Weeks in a row on that goal ride along.
      expect(set.streak).toEqual(expect.objectContaining({ target_minutes: 40, this_week_met: expect.any(Boolean) }));
      expect(['active', 'paused', 'none']).toContain(set.streak.status);
      const dash = (await learnerA.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.weekly_goal.streak).toEqual(set.streak);
    });

    it('counts watching part of a video as a learning day and as weekly minutes (owner 2026-12-13)', async () => {
      const person = await newPerson(adminA, fx.A);
      const course = await makeCourse(adminA, [person.id]);
      await dbQuery(
        'INSERT INTO lesson_video_progress (organization_id, user_id, lesson_id, watched_seconds, updated_at) VALUES ($1, $2, $3, 600, now())',
        [fx.A.id, person.id, course.lessonId],
      );
      const me = await signIn(app, person);
      const dash = (await me.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.learned_today).toBe(true);
      expect(dash.streak).toBeGreaterThanOrEqual(1);
      expect(dash.weekly_goal.minutes_this_week).toBeGreaterThanOrEqual(10);
    });

    it('sends this year against the goal, on the goal route and on Home', async () => {
      const { year_goal } = (await learnerA.get('/api/learner/goal').expect(200)).body;
      expect(year_goal).toMatchObject({ year: new Date().getFullYear(), goal_hours: 30 });
      expect(year_goal.hours).toBeGreaterThanOrEqual(0);
      expect(['reached', 'ahead', 'on_track', 'behind']).toContain(year_goal.status);
      expect(year_goal.expected_pct).toBeGreaterThan(0);
      const dash = (await learnerA.get('/api/learner/dashboard').expect(200)).body;
      expect(dash.year_goal).toEqual(year_goal);
    });

    it('another organisation without a goal gets no pace and no year row, and may not save 40', async () => {
      const b = (await learnerB.get('/api/learner/goal').expect(200)).body;
      expect(b.weekly_goal.org_pace_minutes).toBeNull();
      expect(b.weekly_goal.recommended).toBe(120);
      expect(b.year_goal).toBeNull();
      expect(b.organization_goal.is_set).toBe(false);
      await learnerB.put('/api/learner/goal').send({ minutes: 40 }).expect(400);
    });

    it('clearing the organisation goal hides the year row again', async () => {
      await adminA.patch('/api/admin/organization').send({ yearly_hours_goal: null }).expect(200);
      const a = (await learnerA.get('/api/learner/goal').expect(200)).body;
      expect(a.year_goal).toBeNull();
      expect(a.weekly_goal.org_pace_minutes).toBeNull();
      await learnerA.put('/api/learner/goal').send({ minutes: 40 }).expect(400);
    });
  });

  describe('manager on the profile', () => {
    it('names the active manager in the same organisation', async () => {
      const { profile } = (await learnerA.get('/api/auth/profile').expect(200)).body;
      expect(profile.manager).toEqual({ id: fx.A.manager.id, name: expect.any(String) });
    });

    it('is null when no manager is recorded', async () => {
      const loner = await newPerson(adminA, fx.A);
      const agent = await signIn(app, loner);
      const { profile } = (await agent.get('/api/auth/profile').expect(200)).body;
      expect(profile.manager).toBeNull();
    });
  });
});
