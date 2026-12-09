/**
 * The retention sweep (BACKEND_STRUCTURE §10.43, §10.48). It has no HTTP
 * route: it runs on the worker. RetentionModule is imported by WorkerModule,
 * not AppModule, so RetentionService is not in the API's graph; it is built
 * here from the same three modules the worker uses (config, database,
 * retention) against the e2e database.
 *
 * Guards respected: with the environment's RETENTION_ENABLED=false the sweep is
 * a no-op; the explicit override is exactly what `npm run retention:sweep`
 * passes, first counting (dry run) and then applying.
 */
import { ConfigModule } from '@nestjs/config';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';

import configuration from '@/config/configuration';
import { DatabaseModule } from '@/database/database.module';
import { RetentionModule } from '@/modules/retention/retention.module';
import { RetentionService } from '@/modules/retention/retention.service';

import { createTestApp } from './app';
import { anon, dbQuery, fixtures, newPerson, signIn, type Agent, type Person } from './helpers';
import { provisionOrg } from './support/1';
import { limitedAdmin } from './support/6';
import { tag, waitNotifications } from './support/5';

describe('retention sweep', () => {
  let app: NestExpressApplication;
  let worker: INestApplicationContext;
  let retention: RetentionService;
  const fx = fixtures();
  let adminA: Agent;
  let leaver: Person;
  let recentLeaver: Person;
  let fixtureSnapshot: unknown[];

  const fixtureIds = () => [fx.A.admin, fx.A.manager, fx.A.learner, fx.A.learner2, fx.A.trainer, fx.B.admin, fx.B.learner, fx.platform.admin].map((p) => p.id);
  const snapshot = () => dbQuery('SELECT id, first_name, last_name, email, is_active, anonymized_at FROM users WHERE id = ANY($1) ORDER BY id', [fixtureIds()]);
  const userRow = async (id: number) => (await dbQuery('SELECT first_name, last_name, email, phone, is_active, anonymized_at, password FROM users WHERE id = $1', [id]))[0];

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);

    // RetentionService is worker-only; try the API graph first, as the brief suggests.
    let svc: RetentionService | undefined;
    try { svc = app.get(RetentionService, { strict: false }); } catch { svc = undefined; }
    if (!svc) {
      const mod = await Test.createTestingModule({
        imports: [ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env', load: [configuration], cache: true }), DatabaseModule, RetentionModule],
      }).compile();
      worker = await mod.init();
      svc = worker.get(RetentionService);
    }
    retention = svc;

    // A person with some identity spread around, then deactivated and backdated.
    leaver = await newPerson(adminA, fx.A);
    const me = await signIn(app, leaver);
    await me.patch('/api/auth/profile').send({ phone: '+65 9999 0000' }).expect((r) => expect(r.status).toBeLessThan(300));
    const learner = await signIn(app, fx.A.learner);
    const post = await learner.post('/api/learner/community').send({ type: 'question', title: 'Retention probe', hashtags: [tag()] }).expect(201);
    const before = (await dbQuery("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'community_reply'", [fx.A.learner.id])).length;
    await me.post(`/api/learner/community/${post.body.post.id}/replies`).send({ body: 'From the leaver' }).expect(201);
    await waitNotifications(fx.A.learner.id, 'community_reply', before + 1);
    await me.post('/api/learner/community').send({ type: 'question', title: 'Leaver question', hashtags: [tag()] }).expect(201);

    await adminA.patch(`/api/admin/users/${leaver.id}`).send({ is_active: false }).expect((r) => expect(r.status).toBeLessThan(300));
    await dbQuery("UPDATE users SET deactivated_at = now() - interval '400 days' WHERE id = $1", [leaver.id]);

    // Deactivated today: inside the window, must be left alone.
    recentLeaver = await newPerson(adminA, fx.A);
    await adminA.patch(`/api/admin/users/${recentLeaver.id}`).send({ is_active: false }).expect((r) => expect(r.status).toBeLessThan(300));

    fixtureSnapshot = await snapshot();
  });
  afterAll(async () => {
    await worker?.close();
    await app.close();
  });

  it('deactivation stamps deactivated_at (the clock the sweep reads)', async () => {
    const [r] = await dbQuery('SELECT deactivated_at, is_active FROM users WHERE id = $1', [recentLeaver.id]);
    expect(r.is_active).toBe(0);
    expect(r.deactivated_at).not.toBeNull();
  });

  it('is a no-op while RETENTION_ENABLED is off (the environment default)', async () => {
    const res = await retention.sweep();
    expect(res).toEqual(expect.objectContaining({ enabled: false, candidates: 0, anonymized: 0, purged: {} }));
    expect((await userRow(leaver.id)).first_name).toBe(leaver.firstName);
  });

  it('a dry run counts the person past the window and changes nothing', async () => {
    const before = await userRow(leaver.id);
    const res = await retention.sweep({ enabled: true, dryRun: true });
    expect(res.enabled).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.candidates).toBeGreaterThanOrEqual(1);
    expect(res.anonymized).toBe(0);
    expect(Object.keys(res.purged)).toEqual(expect.arrayContaining(['audit_log', 'notifications_read', 'certificate_files']));
    expect(await userRow(leaver.id)).toEqual(before);
    expect(before.anonymized_at).toBeNull();
    expect(await snapshot()).toEqual(fixtureSnapshot);
  });

  it('applying anonymises the leaver everywhere and leaves everyone else untouched', async () => {
    const fullName = `${leaver.firstName} Temp`;
    const res = await retention.sweep({ enabled: true, dryRun: false });
    expect(res.anonymized).toBeGreaterThanOrEqual(1);

    const u = await userRow(leaver.id);
    expect(`${u.first_name} ${u.last_name}`).toBe('Deleted User');
    expect(u.email).toBe(`deleted+${leaver.id}@retention.invalid`);
    expect(u.email).toMatch(/\.invalid$/);
    expect(u.phone).toBeNull();
    expect(u.is_active).toBe(0);
    expect(u.anonymized_at).not.toBeNull();
    expect(u.password).not.toMatch(/^[0-9a-f]+\.[0-9a-f]+$/);

    // Cannot sign in, by the old address or the tombstone one.
    await anon(app).post('/api/auth/login').send({ email: leaver.email, password: leaver.password }).expect(401);
    await anon(app).post('/api/auth/login').send({ email: u.email, password: leaver.password }).expect(401);

    // The name is gone from a colleague's notification; their own post is removed.
    const named = await dbQuery("SELECT 1 FROM notifications WHERE user_id = $1 AND (actor_name = $2 OR body LIKE $3)", [fx.A.learner.id, fullName, `%${leaver.firstName}%`]);
    expect(named).toHaveLength(0);
    const own = await dbQuery("SELECT deleted_at FROM community_posts WHERE user_id = $1 AND type = 'question'", [leaver.id]);
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((p) => p.deleted_at !== null)).toBe(true);

    // Everyone else: fixture people and the recent leaver are untouched.
    expect(await snapshot()).toEqual(fixtureSnapshot);
    const recent = await userRow(recentLeaver.id);
    expect(recent.first_name).toBe(recentLeaver.firstName);
    expect(recent.anonymized_at).toBeNull();
    await signIn(app, fx.A.learner2);
  });

  it('a second run is a no-op for the person already anonymised', async () => {
    const res = await retention.sweep({ enabled: true, dryRun: false });
    expect(res.anonymized).toBe(0);
    const dry = await retention.sweep({ enabled: true, dryRun: true });
    expect(dry.candidates).toBe(0);
  });

  describe('Edstellar service requests and their conversations', () => {
    const TNA = 'Training Needs Analysis (TNA)';

    it('anonymising a person removes their real name from the conversation and the request contact', async () => {
      const lim = await limitedAdmin(app, adminA, fx.A, ['request_services']);
      const sa = await signIn(app, fx.platform.admin);
      const req = (await lim.agent.post('/api/admin/services/requests').send({ service: TNA }).expect(201)).body.request;
      const fullName = `${lim.person.firstName} Temp`;
      await lim.agent.post(`/api/admin/services/requests/${req.id}/messages`).send({ body: `Hello from the requester ${fullName}` }).expect(201);
      await sa.post(`/api/platform/service-requests/${req.id}/messages`).send({ body: `Thanks ${fullName}, we will call` }).expect(201);
      // Own course, so the training branch always runs whatever other specs seeded.
      const courseName = `Retention Probe Course ${Date.now()}`;
      const [courses] = await dbQuery<{ public_id: string }>(
        "INSERT INTO edstellar_courses (name, category) VALUES ($1, 'Retention Probe') RETURNING public_id", [courseName]);
      let trainingId: number | null = null;
      {
        const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 2, 1)).toISOString().slice(0, 7);
        const c = await lim.agent.post('/api/admin/services/course-requests').send({
          course_ids: [courses.public_id], participants: 5, delivery_mode: 'virtual', preferred_start_month: month,
          contact_name: `${lim.person.firstName} Contact`, contact_phone: '+65 9123 4567',
        }).expect(201);
        trainingId = c.body.request.id;
      }
      const before = await dbQuery('SELECT author_name FROM service_request_messages WHERE request_id = $1 AND side = \'org\'', [req.id]);
      expect(before[0].author_name).toContain(lim.person.firstName);

      // Admin accounts are not editable through PATCH /api/admin/users (by design), so deactivate by SQL: the sweep reads only these columns.
      await dbQuery("UPDATE users SET is_active = 0, deactivated_at = now() - interval '400 days' WHERE id = $1", [lim.person.id]);
      await retention.sweep({ enabled: true, dryRun: false });
      expect((await userRow(lim.person.id)).anonymized_at).not.toBeNull();

      const msgs = await dbQuery('SELECT author_name, side FROM service_request_messages WHERE request_id = $1', [req.id]);
      expect(msgs).toHaveLength(2);
      for (const m of msgs) expect(m.author_name).not.toContain(lim.person.firstName);
      // The person's name written inside the text is scrubbed too (stage 10 backend).
      const bodies = await dbQuery<{ body: string }>('SELECT body FROM service_request_messages WHERE request_id = $1', [req.id]);
      for (const b of bodies) expect(b.body).not.toContain(fullName);
      expect(msgs.find((m) => m.side === 'edstellar')).toBeTruthy();
      const rows = await dbQuery('SELECT contact_name, contact_email, training FROM service_requests WHERE requested_by = $1', [lim.person.id]);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      for (const r of rows) {
        expect(r.contact_name).not.toContain(lim.person.firstName);
        expect(r.contact_email).not.toBe(lim.person.email);
        expect(r.contact_email).toMatch(/@retention\.invalid$/);
        expect(JSON.stringify(r.training ?? {})).not.toContain(lim.person.firstName);
        expect(JSON.stringify(r.training ?? {})).not.toContain('9123 4567');
      }
      expect(trainingId).not.toBeNull();
      await dbQuery('DELETE FROM edstellar_courses WHERE name = $1', [courseName]);
    });

    it('the offboarding purge leaves no service requests or messages for the organization, and none for another', async () => {
      const sa = await signIn(app, fx.platform.admin);
      const Z = await provisionOrg(app, sa);
      const req = (await Z.adminAgent.post('/api/admin/services/requests').send({ service: TNA }).expect(201)).body.request;
      await Z.adminAgent.post(`/api/admin/services/requests/${req.id}/messages`).send({ body: 'Offboarding probe' }).expect(201);
      await sa.post(`/api/platform/service-requests/${req.id}/messages`).send({ body: 'Reply' }).expect(201);
      const other = (await adminA.post('/api/admin/services/requests').send({ service: TNA }).expect(201)).body.request;
      await sa.post(`/api/platform/service-requests/${other.id}/messages`).send({ body: 'Stays' }).expect(201);
      const count = async (sql: string, id: number) => (await dbQuery<{ n: number }>(sql, [id]))[0].n;
      expect(await count('SELECT COUNT(*)::int AS n FROM service_request_messages WHERE organization_id = $1', Z.id)).toBe(2);

      await sa.patch(`/api/platform/organizations/${Z.publicId}`).send({ isActive: false }).expect(200);
      await sa.put(`/api/platform/organizations/${Z.publicId}/data-deletion`).send({ due_at: new Date(Date.now() + 3 * 86_400_000).toISOString() }).expect(200);
      await dbQuery("UPDATE organizations SET data_deletion_due_at = now() - interval '1 hour' WHERE id = $1", [Z.id]);
      await retention.sweep({ enabled: true, dryRun: false });

      expect(await count('SELECT COUNT(*)::int AS n FROM organizations WHERE id = $1 AND data_deleted_at IS NOT NULL', Z.id)).toBe(1);
      expect(await count('SELECT COUNT(*)::int AS n FROM service_requests WHERE organization_id = $1', Z.id)).toBe(0);
      expect(await count('SELECT COUNT(*)::int AS n FROM service_request_messages WHERE organization_id = $1', Z.id)).toBe(0);
      expect(await count('SELECT COUNT(*)::int AS n FROM service_request_messages WHERE request_id = $1', other.id)).toBe(1);
      expect(await count('SELECT COUNT(*)::int AS n FROM service_requests WHERE id = $1', other.id)).toBe(1);
    });
  });

  describe('scoring rules and point adjustments (0095)', () => {
    const seed = async (org: Awaited<ReturnType<typeof provisionOrg>>, reason: string) => {
      const person = await newPerson(org.adminAgent, org);
      await org.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: person.id, mode: 'add', points: 40, reason }).expect(201);
      await org.adminAgent.put('/api/admin/scoring/rules').send({
        gamificationEnabled: true,
        rules: [{ key: 'course_completed', points: 110, enabled: true }],
      }).expect(200);
      await org.adminAgent.post('/api/admin/scoring/lock').expect((r) => expect(r.status).toBeLessThan(300));
      return person;
    };
    const n = async (table: string, orgId: number) =>
      (await dbQuery<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table} WHERE organization_id = $1`, [orgId]))[0].n;

    it('anonymising a person sets their adjustment reasons to Removed and keeps the rows and deltas', async () => {
      const sa = await signIn(app, fx.platform.admin);
      const Z = await provisionOrg(app, sa);
      const person = await seed(Z, 'Helped Zed with the onboarding');
      const other = await newPerson(Z.adminAgent, Z);
      await Z.adminAgent.post('/api/admin/scoring/adjustments').send({ userId: other.id, mode: 'add', points: 7, reason: 'Stays visible' }).expect(201);
      const [before] = await dbQuery("SELECT id, delta FROM point_adjustments WHERE user_id = $1", [person.id]);

      await Z.adminAgent.patch(`/api/admin/users/${person.id}`).send({ is_active: false }).expect((r) => expect(r.status).toBeLessThan(300));
      await dbQuery("UPDATE users SET deactivated_at = now() - interval '400 days' WHERE id = $1", [person.id]);
      await retention.sweep({ enabled: true, dryRun: false });
      expect((await userRow(person.id)).anonymized_at).not.toBeNull();

      const rows = await dbQuery("SELECT id, delta, reason FROM point_adjustments WHERE user_id = $1", [person.id]);
      expect(rows).toEqual([{ id: before.id, delta: before.delta, reason: 'Removed' }]);
      const kept = await dbQuery("SELECT reason FROM point_adjustments WHERE user_id = $1", [other.id]);
      expect(kept.map((r) => r.reason)).toEqual(['Stays visible']);
    });

    it('the offboarding purge removes the organization\'s adjustments, rule versions and lock, and leaves another organization\'s', async () => {
      const sa = await signIn(app, fx.platform.admin);
      const [Z, Y] = [await provisionOrg(app, sa), await provisionOrg(app, sa)];
      await seed(Z, 'Purge me');
      await seed(Y, 'Keep me');
      for (const t of ['point_adjustments', 'scoring_rule_sets', 'scoring_locks']) {
        expect(await n(t, Z.id)).toBeGreaterThan(0);
        expect(await n(t, Y.id)).toBeGreaterThan(0);
      }
      const yCounts = await Promise.all(['point_adjustments', 'scoring_rule_sets', 'scoring_locks'].map((t) => n(t, Y.id)));

      await sa.patch(`/api/platform/organizations/${Z.publicId}`).send({ isActive: false }).expect(200);
      await sa.put(`/api/platform/organizations/${Z.publicId}/data-deletion`).send({ due_at: new Date(Date.now() + 3 * 86_400_000).toISOString() }).expect(200);
      await dbQuery("UPDATE organizations SET data_deletion_due_at = now() - interval '1 hour' WHERE id = $1", [Z.id]);
      await retention.sweep({ enabled: true, dryRun: false });

      expect(await dbQuery('SELECT 1 FROM organizations WHERE id = $1 AND data_deleted_at IS NOT NULL', [Z.id])).toHaveLength(1);
      for (const t of ['point_adjustments', 'scoring_rule_sets', 'scoring_locks']) expect(await n(t, Z.id)).toBe(0);
      expect(await Promise.all(['point_adjustments', 'scoring_rule_sets', 'scoring_locks'].map((t) => n(t, Y.id)))).toEqual(yCounts);
    });
  });

  it('progress shares (0100): anonymising deletes the learner\'s shares and unlinks them as a manager; the offboarding purge removes the organization\'s', async () => {
    const day = new Date(Date.now() + 330 * 60_000 - 86_400_000).toISOString().slice(0, 10); // yesterday, India
    const boss = await newPerson(adminA, fx.A, 'manager');
    const report = await newPerson(adminA, fx.A);
    const sharer = await newPerson(adminA, fx.A);
    await dbQuery('UPDATE users SET manager_id = $2 WHERE id = $1', [report.id, boss.id]);
    await dbQuery('UPDATE users SET manager_id = $2 WHERE id = $1', [sharer.id, fx.A.manager.id]);
    const kept = (await (await signIn(app, report)).post('/api/learner/progress/shares').send({ from: day, to: day }).expect(201)).body.share.id;
    const gone = (await (await signIn(app, sharer)).post('/api/learner/progress/shares').send({ from: day, to: day }).expect(201)).body.share.id;
    expect(await dbQuery('SELECT manager_id FROM progress_shares WHERE public_id = $1', [kept])).toEqual([{ manager_id: boss.id }]);

    for (const p of [boss, sharer]) {
      await adminA.patch(`/api/admin/users/${p.id}`).send({ is_active: false }).expect((r) => expect(r.status).toBeLessThan(300));
      await dbQuery("UPDATE users SET deactivated_at = now() - interval '400 days' WHERE id = $1", [p.id]);
    }
    await retention.sweep({ enabled: true, dryRun: false });
    expect((await userRow(boss.id)).anonymized_at).not.toBeNull();
    expect((await userRow(sharer.id)).anonymized_at).not.toBeNull();

    // The leaver's own shares are gone; a share sent to the leaver stays, unlinked.
    expect(await dbQuery('SELECT 1 FROM progress_shares WHERE learner_id = $1 OR public_id = $2', [sharer.id, gone])).toHaveLength(0);
    expect(await dbQuery('SELECT learner_id, manager_id FROM progress_shares WHERE public_id = $1', [kept])).toEqual([{ learner_id: report.id, manager_id: null }]);
    expect(await dbQuery('SELECT 1 FROM progress_shares WHERE manager_id = $1', [boss.id])).toHaveLength(0);

    // Offboarding purge: the organization's shares go, another organization's stay.
    const sa = await signIn(app, fx.platform.admin);
    const Z = await provisionOrg(app, sa);
    const zLearner = await newPerson(Z.adminAgent, Z);
    await dbQuery(
      "INSERT INTO progress_shares (organization_id, learner_id, range_from, range_to, expires_at) VALUES ($1, $2, $3, $3, now() + interval '30 days')",
      [Z.id, zLearner.id, day],
    );
    const zCount = async () => (await dbQuery<{ n: number }>('SELECT COUNT(*)::int AS n FROM progress_shares WHERE organization_id = $1', [Z.id]))[0].n;
    expect(await zCount()).toBe(1);
    await sa.patch(`/api/platform/organizations/${Z.publicId}`).send({ isActive: false }).expect(200);
    await sa.put(`/api/platform/organizations/${Z.publicId}/data-deletion`).send({ due_at: new Date(Date.now() + 3 * 86_400_000).toISOString() }).expect(200);
    await dbQuery("UPDATE organizations SET data_deletion_due_at = now() - interval '1 hour' WHERE id = $1", [Z.id]);
    await retention.sweep({ enabled: true, dryRun: false });
    expect(await dbQuery('SELECT 1 FROM organizations WHERE id = $1 AND data_deleted_at IS NOT NULL', [Z.id])).toHaveLength(1);
    expect(await zCount()).toBe(0);
    expect(await dbQuery('SELECT 1 FROM progress_shares WHERE public_id = $1', [kept])).toHaveLength(1);
  });
});
