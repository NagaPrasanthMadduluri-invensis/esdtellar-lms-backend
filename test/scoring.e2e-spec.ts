/**
 * Scoring rules, community points and manual point adjustments (0095,
 * CONTEXT.md §8 Recognition). Every test runs in THROWAWAY organizations so
 * changing what an event is paid never disturbs the shared orgs A and B.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, uniq, type Agent, type Person } from './helpers';
import { provisionOrg, type ThrowawayOrg } from './support/1';
import { limitedAdmin, notificationsOf, waitNotifications } from './support/5';
import { makeCourse } from './support/4';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeAi = require('./fake-ai') as { requests: () => { body: { messages?: { role: string; content: string }[] } }[] };

type Row = { type: string; points: number; activity: string; detail?: string | null };
type Rule = { key: string; points: number | null; enabled: boolean; defaultPoints: number | null; pointsEditable: boolean };

describe('scoring rules and manual adjustments', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let sa: Agent;

  // R: rules, lock, adjust, notify.  C: community events.  L: legacy pricing.
  let R: ThrowawayOrg;
  let C: ThrowawayOrg;
  let L: ThrowawayOrg;
  let noScoring: Agent;
  let learnerR: Agent;
  let learnerRP: Person;

  const history = async (agent: Agent) => ((await agent.get('/api/learner/achievements').expect(200)).body.pointsHistory as Row[]);
  const ofType = async (agent: Agent, type: string) => (await history(agent)).filter((h) => h.type === type);
  const rulesOf = (body: { scoring: { rules: Rule[] } }, key: string) => body.scoring.rules.find((r) => r.key === key)!;
  const putRules = (agent: Agent, over: Record<string, { points?: number; enabled?: boolean }> = {}, gamificationEnabled = true) =>
    agent.get('/api/admin/scoring/rules').then((cur) => {
      const rules = (cur.body.scoring.rules as Rule[]).map((r) => ({
        key: r.key,
        points: r.points ?? 0,
        enabled: r.enabled,
        ...over[r.key],
      }));
      return agent.put('/api/admin/scoring/rules').send({ gamificationEnabled, rules });
    });
  const putOk = async (...a: Parameters<typeof putRules>) => {
    const r = await putRules(...a);
    expect(r.status).toBe(200);
    return r;
  };
  const hashtag = () => `t${Math.random().toString(36).slice(2, 8)}`;
  const post = (agent: Agent, extra: Record<string, unknown> = {}) =>
    agent.post('/api/learner/community').send({ type: 'question', title: uniq('Q'), body: 'How?', hashtags: [hashtag()], ...extra });

  beforeAll(async () => {
    app = await createTestApp();
    sa = await signIn(app, fx.platform.admin);
    [R, C, L] = [await provisionOrg(app, sa), await provisionOrg(app, sa), await provisionOrg(app, sa)];
    noScoring = (await limitedAdmin(app, R.adminAgent, R, ['view_reports'])).agent;
    learnerRP = await newPerson(R.adminAgent, R);
    learnerR = await signIn(app, learnerRP);
  });
  afterAll(async () => { await app.close(); });

  describe('rules: read, save, lock, reset', () => {
    it('a fresh organization reads the defaults with version null, in the contract order', async () => {
      const r = await R.adminAgent.get('/api/admin/scoring/rules').expect(200);
      expect(r.body.scoring).toEqual(expect.objectContaining({ version: null, gamificationEnabled: true, locked: false, lockedBy: null }));
      expect(r.body.scoring.rules.map((x: Rule) => x.key)).toEqual([
        'course_completed', 'assessment_passed', 'top_score', 'perfect_score', 'feedback_submitted', 'finished_early',
        'session_attended', 'community_post', 'community_answer', 'marked_helpful', 'journey_completed',
      ]);
      expect(rulesOf(r.body, 'course_completed')).toEqual(expect.objectContaining({ points: 100, defaultPoints: 100, enabled: true, pointsEditable: true }));
      expect(rulesOf(r.body, 'community_post').points).toBe(10);
      expect(rulesOf(r.body, 'community_answer').points).toBe(15);
      expect(rulesOf(r.body, 'marked_helpful').points).toBe(5);
      expect(rulesOf(r.body, 'journey_completed')).toEqual(expect.objectContaining({ points: null, pointsEditable: false }));
      expect(await dbQuery('SELECT 1 FROM scoring_rule_sets WHERE organization_id = $1', [R.id])).toHaveLength(0);
    });

    it('403 without manage_scoring (a limited admin and a learner), on every route', async () => {
      const id = '00000000-0000-4000-8000-000000000000';
      const calls: [string, string, object?][] = [
        ['get', '/api/admin/scoring/rules'],
        ['put', '/api/admin/scoring/rules', { gamificationEnabled: true, rules: [] }],
        ['post', '/api/admin/scoring/reset'],
        ['post', '/api/admin/scoring/lock'],
        ['post', '/api/admin/scoring/unlock'],
        ['post', '/api/admin/scoring/adjustments', { userId: learnerRP.id, mode: 'add', points: 5, reason: 'x' }],
        ['get', '/api/admin/scoring/adjustments'],
        ['post', `/api/admin/scoring/adjustments/${id}/undo`],
      ];
      for (const agent of [noScoring, learnerR]) {
        for (const [m, url, body] of calls) {
          const res = await (agent as unknown as Record<string, (u: string) => { send: (b?: object) => Promise<{ status: number }> }>)[m](url).send(body);
          expect({ m, url, status: res.status }).toEqual({ m, url, status: 403 });
        }
      }
      expect(await dbQuery('SELECT 1 FROM scoring_rule_sets WHERE organization_id = $1', [R.id])).toHaveLength(0);
    });

    it('validates the body: out of range 400, unknown key 422', async () => {
      const bad = (rules: object[]) => R.adminAgent.put('/api/admin/scoring/rules').send({ gamificationEnabled: true, rules });
      await bad([{ key: 'course_completed', points: 1001, enabled: true }]).then((r) => expect(r.status).toBe(400));
      await bad([{ key: 'course_completed', points: -1, enabled: true }]).then((r) => expect(r.status).toBe(400));
      await bad([{ key: 'course_completed', points: 1.5, enabled: true }]).then((r) => expect(r.status).toBe(400));
      await bad([{ key: 'course_completed', points: 'a', enabled: true }]).then((r) => expect(r.status).toBe(400));
      await bad([{ key: 'not_a_rule', points: 5, enabled: true }]).then((r) => expect(r.status).toBe(422));
      expect(await dbQuery('SELECT 1 FROM scoring_rule_sets WHERE organization_id = $1', [R.id])).toHaveLength(0);
    });

    it('a no-op save writes no version and sends no bell', async () => {
      const before = (await notificationsOf(learnerRP.id, 'scoring_rules_updated')).length;
      const r = await putOk(R.adminAgent);
      expect(r.body.changed).toEqual([]);
      expect(r.body.scoring.version).toBeNull();
      expect(await dbQuery('SELECT 1 FROM scoring_rule_sets WHERE organization_id = $1', [R.id])).toHaveLength(0);
      expect((await notificationsOf(learnerRP.id, 'scoring_rules_updated')).length).toBe(before);
    });

    it('saves, round-trips, bells every active learner with the changed value, and logs it', async () => {
      const second = await newPerson(R.adminAgent, R);
      const inactive = await newPerson(R.adminAgent, R);
      await dbQuery('UPDATE users SET is_active = 0 WHERE id = $1', [inactive.id]);
      const r = await putOk(R.adminAgent, { course_completed: { points: 120 }, session_attended: { points: 60 } });
      expect(r.body.changed).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'course_completed', fromPoints: 100, toPoints: 120 }),
        expect.objectContaining({ key: 'session_attended', fromPoints: 40, toPoints: 60 }),
      ]));
      expect(r.body.changed).toHaveLength(2);
      expect(r.body.scoring.version).toBe(1);
      expect(r.body.scoring.savedBy).toEqual(expect.objectContaining({ id: R.admin.id }));
      const g = await R.adminAgent.get('/api/admin/scoring/rules').expect(200);
      expect(rulesOf(g.body, 'course_completed').points).toBe(120);
      expect(rulesOf(g.body, 'session_attended').points).toBe(60);
      expect(rulesOf(g.body, 'assessment_passed').points).toBe(50);

      const bells = await waitNotifications(learnerRP.id, 'scoring_rules_updated', 1);
      expect(bells[0].title).toMatch(/^Scoring rules updated: .* is now \d+ points/);
      expect(bells[0].title).toMatch(/and 1 more/);
      expect((await waitNotifications(second.id, 'scoring_rules_updated', 1)).length).toBeGreaterThanOrEqual(1);
      expect(await notificationsOf(inactive.id, 'scoring_rules_updated')).toHaveLength(0);

      const lp = await learnerR.get('/api/learner/leaderboard').expect(200);
      expect(lp.body.pointRules.find((x: { key: string }) => x.key === 'course_completed').points).toBe(120);
      expect(lp.body.pointNotes.join(' ')).toMatch(/already earned keep/i);
      const log = await dbQuery('SELECT 1 FROM activity_log WHERE organization_id = $1 AND type = $2', [R.id, 'scoring_rules_saved']);
      expect(log.length).toBeGreaterThanOrEqual(1);
    });

    it('locks (409 on a second lock), refuses edits and reset while locked, unlocks (409 on a second unlock)', async () => {
      const l = await R.adminAgent.post('/api/admin/scoring/lock').expect(201);
      expect(l.body.scoring.locked).toBe(true);
      expect(l.body.scoring.lockedBy).toEqual(expect.objectContaining({ id: R.admin.id }));
      expect(l.body.scoring.lockedAt).toEqual(expect.any(String));
      expect(await dbQuery('SELECT locked_by FROM scoring_locks WHERE organization_id = $1', [R.id])).toEqual([{ locked_by: R.admin.id }]);
      await R.adminAgent.post('/api/admin/scoring/lock').expect(409);

      const put = await putRules(R.adminAgent, { course_completed: { points: 130 } });
      expect(put.status).toBe(409);
      expect(put.body.message).toBe('Scoring rules are locked. Unlock them to edit.');
      await R.adminAgent.post('/api/admin/scoring/reset').expect(409);
      const lp = await learnerR.get('/api/learner/leaderboard').expect(200);
      expect(lp.body.scoring).toEqual(expect.objectContaining({ locked: true, paused: false }));
      expect(lp.body.scoring.lockedAt).toEqual(expect.any(String));
      const admin = await R.adminAgent.get('/api/admin/leaderboard').expect(200);
      expect(admin.body.scoring).toEqual(expect.objectContaining({ locked: true, paused: false }));

      const u = await R.adminAgent.post('/api/admin/scoring/unlock').expect(201);
      expect(u.body.scoring.locked).toBe(false);
      expect(await dbQuery('SELECT 1 FROM scoring_locks WHERE organization_id = $1', [R.id])).toHaveLength(0);
      await R.adminAgent.post('/api/admin/scoring/unlock').expect(409);
      await putOk(R.adminAgent, { course_completed: { points: 120 } });
    });

    it('reset restores the defaults in a new version; a second reset changes nothing', async () => {
      const r = await R.adminAgent.post('/api/admin/scoring/reset').expect(201);
      expect(rulesOf(r.body, 'course_completed').points).toBe(100);
      expect(rulesOf(r.body, 'session_attended').points).toBe(40);
      expect(r.body.changed.length).toBeGreaterThanOrEqual(2);
      const versions = await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM scoring_rule_sets WHERE organization_id = $1', [R.id]);
      const again = await R.adminAgent.post('/api/admin/scoring/reset').expect(201);
      expect(again.body.changed).toEqual([]);
      expect(await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM scoring_rule_sets WHERE organization_id = $1', [R.id])).toEqual(versions);
      expect((await dbQuery('SELECT 1 FROM activity_log WHERE organization_id = $1 AND type = $2', [R.id, 'scoring_rules_reset'])).length).toBeGreaterThanOrEqual(1);
      for (const t of ['scoring_rules_locked', 'scoring_rules_unlocked']) {
        expect((await dbQuery('SELECT 1 FROM activity_log WHERE organization_id = $1 AND type = $2', [R.id, t])).length).toBeGreaterThanOrEqual(1);
      }
    });
  });

  describe('forward-only pricing', () => {
    it('an old completion keeps 100, a new one pays 120, and the standings equal the history sum', async () => {
      const F = await provisionOrg(app, sa);
      const p1 = await newPerson(F.adminAgent, F);
      const a1 = await signIn(app, p1);
      const c1 = await makeCourse(F.adminAgent, { assign: [p1.id] });
      await a1.post(`/api/learner/lessons/${c1.lessons[0].publicId}/complete`).expect(200);
      await putOk(F.adminAgent, { course_completed: { points: 120 } });
      const c2 = await makeCourse(F.adminAgent, { assign: [p1.id] });
      await a1.post(`/api/learner/lessons/${c2.lessons[0].publicId}/complete`).expect(200);

      const done = (await ofType(a1, 'course_completed')).map((h) => h.points).sort((a, b) => a - b);
      expect(done).toEqual([100, 120]);
      const hist = await history(a1);
      const board = await a1.get('/api/learner/leaderboard').expect(200);
      expect(board.body.me.allTimePoints).toBe(hist.reduce((s, h) => s + h.points, 0));
      await F.adminAgent.get('/api/admin/scoring/rules').expect(200);
    });

    it('a rule switched off keeps old points and pays 0 afterwards, and the learner list hides it', async () => {
      const F = await provisionOrg(app, sa);
      const p = await newPerson(F.adminAgent, F);
      const a = await signIn(app, p);
      const c1 = await makeCourse(F.adminAgent, { assign: [p.id] });
      await a.post(`/api/learner/lessons/${c1.lessons[0].publicId}/complete`).expect(200);
      const off = await putOk(F.adminAgent, { course_completed: { enabled: false } });
      expect(off.body.changed).toEqual([expect.objectContaining({ key: 'course_completed', fromEnabled: true, toEnabled: false })]);
      const c2 = await makeCourse(F.adminAgent, { assign: [p.id] });
      await a.post(`/api/learner/lessons/${c2.lessons[0].publicId}/complete`).expect(200);
      // The 0-point event is not listed in history, and the total shows it paid nothing.
      expect((await ofType(a, 'course_completed')).map((h) => h.points)).toEqual([100]);
      expect((await a.get('/api/learner/leaderboard').expect(200)).body.me.allTimePoints).toBe((await history(a)).reduce((n, h) => n + h.points, 0));
      // The admin still lists it, as Off.
      const adm = await F.adminAgent.get('/api/admin/scoring/rules').expect(200);
      expect(rulesOf(adm.body, 'course_completed')).toEqual(expect.objectContaining({ enabled: false }));
      const lb = await a.get('/api/learner/leaderboard').expect(200);
      expect(lb.body.pointRules.map((x: { key: string }) => x.key)).not.toContain('course_completed');
      expect(lb.body.pointRules.map((x: { key: string }) => x.key)).toContain('assessment_passed');
    });

    it('LEGACY: events before an organization\'s launch version pay 0 (and are not listed), new ones pay 10', async () => {
      const p = await newPerson(L.adminAgent, L);
      const a = await signIn(app, p);
      const old = await post(a).expect(201);
      await dbQuery("UPDATE community_posts SET created_at = now() - interval '2 days' WHERE public_id = $1", [old.body.post.id]);
      await dbQuery(
        `INSERT INTO scoring_rule_sets (organization_id, version, rule_values, rule_enabled, gamification_enabled, source, effective_from)
         VALUES ($1, 1, '{"community_post":10,"community_answer":15,"marked_helpful":5}'::jsonb, '{}'::jsonb, true, 'launch', now())`,
        [L.id],
      );
      await post(a).expect(201);
      expect((await ofType(a, 'community_post')).map((h) => h.points)).toEqual([10]);
      const lb = await a.get('/api/learner/leaderboard').expect(200);
      expect(lb.body.me.allTimePoints).toBe(10);
    });
  });

  describe('gamification off', () => {
    it('the learner board is paused at 0, the admin board keeps real points, badges are unchanged', async () => {
      const G = await provisionOrg(app, sa);
      const p = await newPerson(G.adminAgent, G);
      const a = await signIn(app, p);
      const c = await makeCourse(G.adminAgent, { assign: [p.id] });
      await a.post(`/api/learner/lessons/${c.lessons[0].publicId}/complete`).expect(200);
      const badgesBefore = ((await a.get('/api/learner/badges').expect(200)).body.badges as { earned: boolean }[]).filter((b) => b.earned).length;
      const realTotal = (await a.get('/api/learner/leaderboard').expect(200)).body.me.allTimePoints;
      expect(realTotal).toBeGreaterThanOrEqual(100);

      const off = await putOk(G.adminAgent, {}, false);
      expect(off.body.gamificationChanged).toBe(true);
      const lb = await a.get('/api/learner/leaderboard').expect(200);
      expect(lb.body.scoring.paused).toBe(true);
      expect(lb.body.me.allTimePoints).toBe(0);
      expect(lb.body.me.monthPoints).toBe(0);
      for (const row of lb.body.allLearners) expect(row.allTimePoints).toBe(0);
      const ach = await a.get('/api/learner/achievements').expect(200);
      expect(ach.body.summary.pointsPaused).toBe(true);
      expect(ach.body.summary.points).toBe(0);
      expect(ach.body.pointsHistory.length).toBeGreaterThan(0);
      expect((await a.get('/api/learner/dashboard').expect(200)).body.points_paused).toBe(true);

      const admin = await G.adminAgent.get('/api/admin/leaderboard').expect(200);
      expect(admin.body.scoring.paused).toBe(true);
      const row = (admin.body.leaderboard ?? admin.body.learners ?? admin.body.rows ?? []).find((l: { id: number }) => l.id === p.id);
      if (row) expect(row.allTimePoints ?? row.points).toBeGreaterThanOrEqual(100);
      const badgesAfter = ((await a.get('/api/learner/badges').expect(200)).body.badges as { earned: boolean }[]).filter((b) => b.earned).length;
      expect(badgesAfter).toBe(badgesBefore);

      // Events earned while off pay nothing, also after it is switched back on.
      const c2 = await makeCourse(G.adminAgent, { assign: [p.id] });
      await a.post(`/api/learner/lessons/${c2.lessons[0].publicId}/complete`).expect(200);
      await putOk(G.adminAgent, {}, true);
      expect((await ofType(a, 'course_completed')).map((h) => h.points)).toEqual([100]);
      expect((await a.get('/api/learner/leaderboard').expect(200)).body.me.allTimePoints).toBe(realTotal);
    });
  });

  describe('community events', () => {
    let author: Agent;
    let authorP: Person;
    let other: Agent;
    let otherP: Person;
    beforeAll(async () => {
      authorP = await newPerson(C.adminAgent, C);
      otherP = await newPerson(C.adminAgent, C);
      author = await signIn(app, authorP);
      other = await signIn(app, otherP);
    });

    it('a post pays 10; a kudos post pays nothing; the 11th post of the day pays nothing', async () => {
      await post(author).expect(201);
      expect((await ofType(author, 'community_post')).map((h) => h.points)).toEqual([10]);
      await author.post('/api/learner/community/kudos').send({ recipientUserId: otherP.id, message: 'Thanks a lot' }).expect(201);
      expect(await ofType(author, 'community_post')).toHaveLength(1);
      for (let i = 0; i < 10; i++) await post(author).expect(201);
      const rows = await ofType(author, 'community_post');
      expect(rows).toHaveLength(10);
      const board = await author.get('/api/learner/leaderboard').expect(200);
      expect(board.body.me.allTimePoints).toBe(100);
    });

    it('a reply on someone else\'s post pays 15; a reply on your own post pays 0; a helpful reaction pays the author 5; a self reaction pays nothing', async () => {
      const p = await post(other).expect(201);
      const id = p.body.post.id as string;
      await author.post(`/api/learner/community/${id}/replies`).send({ body: 'Try this' }).expect(201);
      expect((await ofType(author, 'community_answer')).map((h) => h.points)).toEqual([15]);
      await other.post(`/api/learner/community/${id}/replies`).send({ body: 'Thanks' }).expect(201);
      expect(await ofType(other, 'community_answer')).toHaveLength(0);

      expect(await ofType(other, 'marked_helpful')).toHaveLength(0);
      await other.put(`/api/learner/community/${id}/reaction`).send({ kind: 'helpful' }).expect(200);
      expect(await ofType(other, 'marked_helpful')).toHaveLength(0);
      await author.put(`/api/learner/community/${id}/reaction`).send({ kind: 'helpful' }).expect(200);
      expect((await ofType(other, 'marked_helpful')).map((h) => h.points)).toEqual([5]);
    });

    it('replies cap at 20 paying per user per day', async () => {
      const t = await post(other).expect(201);
      const [{ id }] = await dbQuery<{ id: number }>('SELECT id FROM community_posts WHERE public_id = $1', [t.body.post.id]);
      const before = (await ofType(author, 'community_answer')).length;
      await dbQuery(
        `INSERT INTO community_replies (organization_id, post_id, user_id, body, created_at)
         SELECT $1, $2, $3, 'bulk', now() FROM generate_series(1, 25)`,
        [C.id, id, authorP.id],
      );
      expect((await ofType(author, 'community_answer')).length).toBe(20);
      expect(before).toBeLessThanOrEqual(20);
    });

    it('a deleted post stops paying', async () => {
      const p = await post(other).expect(201);
      const before = (await ofType(other, 'community_post')).length;
      await dbQuery('UPDATE community_posts SET deleted_at = now() WHERE public_id = $1', [p.body.post.id]);
      expect((await ofType(other, 'community_post')).length).toBe(before - 1);
    });
  });

  describe('manual adjustments', () => {
    let target: Person;
    let t: Agent;
    const adjust = (body: object) => R.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: target.id, ...body });
    const total = async () => (await t.get('/api/learner/leaderboard').expect(200)).body.me.allTimePoints as number;

    beforeAll(async () => {
      target = await newPerson(R.adminAgent, R);
      t = await signIn(app, target);
    });

    it('add +50 pays, bells the learner, shows in history and the Activity log', async () => {
      const r = await adjust({ mode: 'add', points: 50, reason: '  Great help  ' }).expect(201);
      expect(r.body.total).toBe(50);
      expect(r.body.adjustment).toEqual(expect.objectContaining({ userId: target.id, delta: 50, mode: 'add', reason: 'Great help', reversed: false, reversesId: null }));
      expect(r.body.adjustment.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.body.adjustment.createdBy).toEqual(expect.objectContaining({ id: R.admin.id }));
      expect(await total()).toBe(50);
      const row = (await ofType(t, 'manual_adjustment'))[0];
      expect(row).toEqual(expect.objectContaining({ points: 50, activity: 'Awarded by L&D', detail: 'Great help' }));
      const bells = await waitNotifications(target.id, 'points_awarded', 1);
      expect(bells[0].title).toBe('You were awarded 50 points: Great help');
      expect((await dbQuery('SELECT 1 FROM activity_log WHERE organization_id = $1 AND type = $2', [R.id, 'points_adjusted'])).length).toBeGreaterThanOrEqual(1);
      const admin = await R.adminAgent.get('/api/admin/leaderboard').expect(200);
      expect(JSON.stringify(admin.body)).toContain(String(target.id));
    });

    it('remove -20 sends no bell and is labelled Adjusted by L&D', async () => {
      const r = await adjust({ mode: 'add', points: -20, reason: 'Correction' }).expect(201);
      expect(r.body.total).toBe(30);
      expect(await notificationsOf(target.id, 'points_awarded')).toHaveLength(1);
      expect((await ofType(t, 'manual_adjustment')).find((h) => h.points === -20)).toEqual(expect.objectContaining({ activity: 'Adjusted by L&D' }));
    });

    it('refuses below 0, the same total, zero, a 201-character reason, and a missing reason', async () => {
      const low = await adjust({ mode: 'add', points: -31, reason: 'too far' });
      expect(low.status).toBe(422);
      expect(low.body.message).toMatch(/below 0/);
      const same = await adjust({ mode: 'set', points: 30, reason: 'same' });
      expect(same.status).toBe(422);
      expect(same.body.message).toMatch(/already has that total/);
      await adjust({ mode: 'add', points: 0, reason: 'zero' }).then((x) => expect(x.status).toBe(400));
      await adjust({ mode: 'add', points: 5, reason: 'x'.repeat(201) }).then((x) => expect(x.status).toBe(400));
      await adjust({ mode: 'add', points: 5, reason: '   ' }).then((x) => expect(x.status).toBe(400));
      await adjust({ mode: 'nope', points: 5, reason: 'x' }).then((x) => expect(x.status).toBe(400));
      expect(await total()).toBe(30);
    });

    it('set total computes the delta from the current total', async () => {
      const r = await adjust({ mode: 'set', points: 200, reason: 'Reset to 200' }).expect(201);
      expect(r.body.adjustment).toEqual(expect.objectContaining({ delta: 170, mode: 'set' }));
      expect(r.body.total).toBe(200);
      const down = await adjust({ mode: 'set', points: 0, reason: 'Wipe' }).expect(201);
      expect(down.body.adjustment.delta).toBe(-200);
      expect(await total()).toBe(0);
    });

    it('undo adds the opposite adjustment once; a second undo is 409; an undo cannot be undone; no bell', async () => {
      const bells = (await notificationsOf(target.id, 'points_awarded')).length;
      const a = await adjust({ mode: 'add', points: 40, reason: 'Workshop' }).expect(201);
      expect(a.body.total).toBe(40);
      const bellsAfterAward = (await notificationsOf(target.id, 'points_awarded')).length;
      expect(bellsAfterAward).toBe(bells + 1);
      const id = a.body.adjustment.id as string;
      const u = await R.adminAgent.post(`/api/admin/scoring/adjustments/${id}/undo`).expect(201);
      expect(u.body.total).toBe(0);
      expect(u.body.adjustment).toEqual(expect.objectContaining({ delta: -40, reversesId: id, reason: 'Undo: Workshop' }));
      expect((await notificationsOf(target.id, 'points_awarded')).length).toBe(bellsAfterAward);
      const two = await R.adminAgent.post(`/api/admin/scoring/adjustments/${id}/undo`);
      expect(two.status).toBe(409);
      expect(two.body.message).toMatch(/Already undone/);
      const redo = await R.adminAgent.post(`/api/admin/scoring/adjustments/${u.body.adjustment.id}/undo`);
      expect(redo.status).toBe(422);
      expect(redo.body.message).toMatch(/cannot be undone/);
      const list = await R.adminAgent.get('/api/admin/scoring/adjustments').query({ userId: target.id }).expect(200);
      expect(list.body.total).toBeGreaterThanOrEqual(2);
      expect(list.body.adjustments.find((x: { id: string }) => x.id === id).reversed).toBe(true);
      expect((await dbQuery('SELECT 1 FROM activity_log WHERE organization_id = $1 AND type = $2', [R.id, 'points_adjustment_undone'])).length).toBeGreaterThanOrEqual(1);
    });

    it('undo that would go below 0 is 422', async () => {
      const a = await adjust({ mode: 'add', points: 25, reason: 'Temp' }).expect(201);
      await adjust({ mode: 'add', points: -25, reason: 'Take back' }).expect(201);
      const u = await R.adminAgent.post(`/api/admin/scoring/adjustments/${a.body.adjustment.id}/undo`);
      expect(u.status).toBe(422);
      expect(u.body.message).toMatch(/below 0/);
    });

    it('lists with limit and offset (max 100) and counts the total', async () => {
      const page = await R.adminAgent.get('/api/admin/scoring/adjustments').query({ limit: 2, offset: 0 }).expect(200);
      expect(page.body.adjustments).toHaveLength(2);
      expect(page.body.total).toBeGreaterThan(2);
      await R.adminAgent.get('/api/admin/scoring/adjustments').query({ limit: 101 }).then((r) => expect(r.status).toBe(400));
    });

    it('is allowed while the rules are locked', async () => {
      await R.adminAgent.post('/api/admin/scoring/lock').expect(201);
      try {
        await adjust({ mode: 'add', points: 10, reason: 'Locked ok' }).expect(201);
      } finally {
        await R.adminAgent.post('/api/admin/scoring/unlock').expect(201);
      }
    });

    it('refuses an inactive learner (422) and a non-learner or unknown user (404)', async () => {
      const gone = await newPerson(R.adminAgent, R);
      await dbQuery('UPDATE users SET is_active = 0 WHERE id = $1', [gone.id]);
      const r = await R.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: gone.id, mode: 'add', points: 5, reason: 'x' });
      expect(r.status).toBe(422);
      expect(r.body.message).toMatch(/not active/);
      await R.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: R.admin.id, mode: 'add', points: 5, reason: 'x' }).then((x) => expect(x.status).toBe(404));
      await R.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: 999999999, mode: 'add', points: 5, reason: 'x' }).then((x) => expect(x.status).toBe(404));
    });
  });

  describe('review fixes (rerun 1)', () => {
    it('a fresh organization with no launch row: a post pays 10, a first Save keeps it at 10 and the total unchanged', async () => {
      const F = await provisionOrg(app, sa);
      expect(await dbQuery("SELECT 1 FROM scoring_rule_sets WHERE organization_id = $1", [F.id])).toHaveLength(0);
      const p = await newPerson(F.adminAgent, F);
      const a = await signIn(app, p);
      await post(a).expect(201);
      expect((await ofType(a, 'community_post')).map((h) => h.points)).toEqual([10]);
      const before = (await a.get('/api/learner/leaderboard').expect(200)).body.me.allTimePoints;
      expect(before).toBe(10);

      const saved = await putOk(F.adminAgent, { course_completed: { points: 120 } });
      expect(saved.body.scoring.version).toBe(1);
      expect(await dbQuery("SELECT 1 FROM scoring_rule_sets WHERE organization_id = $1 AND source = 'launch'", [F.id])).toHaveLength(0);
      expect((await ofType(a, 'community_post')).map((h) => h.points)).toEqual([10]);
      expect((await a.get('/api/learner/leaderboard').expect(200)).body.me.allTimePoints).toBe(before);
    });

    it('while gamification is off the learner AI context carries null points and the rank bell has no points figure', async () => {
      const P = await provisionOrg(app, sa);
      const p = await newPerson(P.adminAgent, P);
      const a = await signIn(app, p);
      await P.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: p.id, mode: 'add', points: 300, reason: 'Seed' }).expect(201);
      await putOk(P.adminAgent, {}, false);

      // AI coach context and lenses payload.
      const contextOf = (since: number) => {
        const out: Record<string, unknown>[] = [];
        for (const r of fakeAi.requests().slice(since)) {
          for (const m of r.body.messages ?? []) {
            if (m.role !== 'user') continue;
            const start = m.content.indexOf('{');
            if (start < 0) continue;
            try { out.push(JSON.parse(m.content.slice(start))); } catch { /* not the context message */ }
          }
        }
        return out;
      };
      const since = fakeAi.requests().length;
      await a.post('/api/learner/ai/insights/refresh').expect(200);
      await a.post('/api/learner/ai/lens/course_recommendations/refresh').expect(200);
      const ctxs = contextOf(since).filter((c) => c.engagement || c.points);
      expect(ctxs.length).toBeGreaterThan(0);
      for (const c of ctxs) {
        const e = (c.engagement ?? c.points) as { points: number | null; monthPoints: number | null };
        expect(e.points).toBeNull();
        expect(e.monthPoints).toBeNull();
      }

      // Rank bell: a completion while paused syncs badges; the sole learner is #1.
      const course = await makeCourse(P.adminAgent, { assign: [p.id] });
      await a.post(`/api/learner/lessons/${course.lessons[0].publicId}/complete`).expect(200);
      const bells = await waitNotifications(p.id, 'leaderboard_rank', 1);
      expect(bells[0].body).not.toMatch(/\d+\s+points/i);
      expect(bells[0].body).toBe('See where everyone stands.');
      await a.get('/api/learner/dashboard').expect(200);
      expect(await notificationsOf(p.id, 'points_milestone')).toHaveLength(0);
    });

    it('control: with gamification on the same flow does announce a points milestone and a rank bell with points', async () => {
      const P = await provisionOrg(app, sa);
      const p = await newPerson(P.adminAgent, P);
      const a = await signIn(app, p);
      await P.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: p.id, mode: 'add', points: 300, reason: 'Seed' }).expect(201);
      const course = await makeCourse(P.adminAgent, { assign: [p.id] });
      await a.post(`/api/learner/lessons/${course.lessons[0].publicId}/complete`).expect(200);
      await waitNotifications(p.id, 'points_milestone', 1);
      const bells = await waitNotifications(p.id, 'leaderboard_rank', 1);
      expect(bells[0].body).toMatch(/\d+ points/);
    });

    it('a pre-launch (legacy, 0 point) community post does not appear in the points history', async () => {
      const H = await provisionOrg(app, sa);
      const p = await newPerson(H.adminAgent, H);
      const a = await signIn(app, p);
      const old = await post(a).expect(201);
      await dbQuery("UPDATE community_posts SET created_at = now() - interval '2 days' WHERE public_id = $1", [old.body.post.id]);
      await dbQuery(
        `INSERT INTO scoring_rule_sets (organization_id, version, rule_values, rule_enabled, gamification_enabled, source, effective_from)
         VALUES ($1, 1, '{"community_post":10,"community_answer":15,"marked_helpful":5}'::jsonb, '{}'::jsonb, true, 'launch', now())`,
        [H.id],
      );
      await post(a).expect(201);
      expect((await ofType(a, 'community_post')).map((h) => h.points)).toEqual([10]);
    });

    it('deleted parent: a third party\'s reply keeps paying 15; the author\'s own deleted post stops paying', async () => {
      const D = await provisionOrg(app, sa);
      const authorD = await newPerson(D.adminAgent, D);
      const replierD = await newPerson(D.adminAgent, D);
      const [author, replier] = [await signIn(app, authorD), await signIn(app, replierD)];
      const created = await post(author).expect(201);
      await replier.post(`/api/learner/community/${created.body.post.id}/replies`).send({ body: 'Try this' }).expect(201);
      expect((await ofType(replier, 'community_answer')).map((h) => h.points)).toEqual([15]);
      expect((await ofType(author, 'community_post')).map((h) => h.points)).toEqual([10]);

      await dbQuery('UPDATE community_posts SET deleted_at = now() WHERE public_id = $1', [created.body.post.id]);
      expect((await ofType(replier, 'community_answer')).map((h) => h.points)).toEqual([15]);
      expect(await ofType(author, 'community_post')).toHaveLength(0);
    });

    it('0095 grant is one-shot: re-running it does not re-grant a removed manage_scoring or bump perm_version', async () => {
      const G = await provisionOrg(app, sa);
      const migration = readFileSync(join(__dirname, '..', 'src', 'database', 'migrations', '0095_scoring_rules.sql'), 'utf8');
      const grant = migration.slice(migration.indexOf('WITH added AS'), migration.indexOf('-- 6.'));
      expect(grant).toContain('manage_scoring');
      const holds = () => dbQuery<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.organization_id = $1 AND rp.permission = 'manage_scoring'", [G.id]);
      const version = async () => (await dbQuery<{ v: number }>('SELECT perm_version AS v FROM organizations WHERE id = $1', [G.id]))[0].v;
      expect((await holds())[0].n).toBeGreaterThanOrEqual(1);
      await dbQuery(
        "DELETE FROM role_permissions WHERE permission = 'manage_scoring' AND role_id IN (SELECT id FROM roles WHERE organization_id = $1)", [G.id]);
      const v0 = await version();
      await dbQuery(grant);
      expect((await holds())[0].n).toBe(0);
      expect(await version()).toBe(v0);
    });
  });

  describe('another organization', () => {
    it('cannot adjust, list or undo across organizations (404), and rules are per organization', async () => {
      const other = await newPerson(C.adminAgent, C);
      await R.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: other.id, mode: 'add', points: 5, reason: 'x' }).then((x) => expect(x.status).toBe(404));
      const mine = await R.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: learnerRP.id, mode: 'add', points: 5, reason: 'mine' }).expect(201);
      await C.adminAgent.post(`/api/admin/scoring/adjustments/${mine.body.adjustment.id}/undo`).then((x) => expect(x.status).toBe(404));
      await C.adminAgent.post('/api/admin/scoring/adjustments/00000000-0000-4000-8000-000000000000/undo').then((x) => expect(x.status).toBe(404));
      await C.adminAgent.post('/api/admin/scoring/adjustments/not-a-uuid/undo').then((x) => expect(x.status).toBe(400));
      const list = await C.adminAgent.get('/api/admin/scoring/adjustments').expect(200);
      expect(list.body.adjustments.map((a: { reason: string }) => a.reason)).not.toContain('mine');
      const cRules = await C.adminAgent.get('/api/admin/scoring/rules').expect(200);
      expect(cRules.body.scoring.version).toBeNull();
      // Org A's agents are not affected either.
      const adminA = await signIn(app, fx.A.admin);
      const aList = await adminA.get('/api/admin/scoring/adjustments').expect(200);
      expect(aList.body.adjustments.map((a: { reason: string }) => a.reason)).not.toContain('mine');
    });
  });
});
