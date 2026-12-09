/**
 * xAPI packages beside SCORM (0091, CONTEXT.md xAPI package): Tin Can and cmi5
 * packages live in the SCORM library, launch through `learner/xapi/launch`,
 * and report to Spectra's own LRS with a PER-LAUNCH credential that writes for
 * ONE learner and ONE package only. Their statements are scored by the same
 * path a SCORM commit takes (tracking, attempts, lesson completion).
 *
 * Upload needs R2, which the test environment lacks (see scorm.e2e-spec), so
 * package rows are written directly, as an upload would leave them.
 */
import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { anon, dbQuery, fixtures, newPerson, signIn, uniq, type Agent } from './helpers';
import { TEST_DUE } from './helpers';

const V = { 'X-Experience-API-Version': '1.0.3' };
const ENDPOINT = 'http://127.0.0.1/api/xapi/';
const PASSED = 'http://adlnet.gov/expapi/verbs/passed';
const PROGRESSED = 'http://adlnet.gov/expapi/verbs/progressed';

describe('xAPI packages (Tin Can and cmi5)', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let learnerA: Agent;
  let learnerB: Agent;

  const makePackage = async (standard: 'tincan' | 'cmi5' | 'scorm', orgId = fx.A.id, createdBy = fx.A.admin.id) => {
    const [row] = await dbQuery<{ id: number; public_id: string }>(
      `INSERT INTO scorm_packages (title, version, entry_point, package_dir, organization_id, created_by, standard, activity_id,
                                   cmi5_move_on, cmi5_mastery_score, claimed_at)
       VALUES ($1, '2004', 'index.html', $2, $3, $4, $5, $6, $7, $8, now()) RETURNING id, public_id`,
      [uniq(`Pkg-${standard}`), randomUUID(), orgId, createdBy, standard, `https://example.com/activity/${uniq('a')}`,
        standard === 'cmi5' ? 'Passed' : null, standard === 'cmi5' ? 0.8 : null],
    );
    return { id: Number(row.id), publicId: row.public_id };
  };

  /** Launch as `agent`, returning the parsed launch query. */
  const launch = async (agent: Agent, packageId: number | string) => {
    const r = await agent.post(`/api/learner/xapi/launch/${packageId}`).send({ endpoint: ENDPOINT }).expect(200);
    return { body: r.body.launch, q: new URLSearchParams(r.body.launch.url.split('?')[1]) };
  };
  const statement = (verb: string, activityId: string, over: Record<string, unknown> = {}) => ({
    actor: { mbox: 'mailto:whoever@example.com', objectType: 'Agent' },
    verb: { id: verb },
    object: { id: activityId, objectType: 'Activity' },
    result: { success: true, completion: true, score: { scaled: 0.92 }, duration: 'PT12M' },
    timestamp: new Date().toISOString(),
    ...over,
  });

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    learnerA = await signIn(app, fx.A.learner);
    learnerB = await signIn(app, fx.B.learner);
  });
  afterAll(async () => {
    await app.close();
  });

  it('the library shows each package\'s standard', async () => {
    const pkg = await makePackage('tincan');
    const list = await adminA.get('/api/admin/scorm').expect(200);
    expect(list.body.packages.find((p: { id: number }) => Number(p.id) === pkg.id).standard).toBe('tincan');
  });

  it('lesson lists carry the package standard, so the editor can label an xAPI lesson', async () => {
    const pkg = await makePackage('tincan');
    const c = await adminA.post('/api/admin/courses').send({ name: uniq('xAPI lesson course'), category: 'Technical' }).expect(201);
    const courseId = c.body.course.id;
    const m = await adminA.post(`/api/admin/courses/${courseId}/modules`).send({ title: 'Module 1' }).expect(201);
    const l = await adminA.post(`/api/admin/modules/${m.body.module.id}/lessons`)
      .send({ title: 'Tin Can lesson', content_type: 'link', content_url: 'https://example.test/x', duration_minutes: 10 }).expect(201);
    await dbQuery("UPDATE lessons SET content_type = 'scorm', content_url = NULL, scorm_package_id = $1 WHERE id = $2", [pkg.id, l.body.lesson.id]);

    const all = await adminA.get(`/api/admin/courses/${courseId}/lessons`).expect(200);
    const row = all.body.lessons.find((x: { id: number }) => Number(x.id) === Number(l.body.lesson.id));
    expect(row.package_standard).toBe('tincan');

    const byModule = await adminA.get(`/api/admin/modules/${m.body.module.id}/lessons`).expect(200);
    expect(byModule.body.lessons[0].packageStandard).toBe('tincan');

    // Another organisation's admin never sees this course's lessons.
    await adminB.get(`/api/admin/courses/${courseId}/lessons`).expect(404);
  });

  it('a Tin Can launch is for an assigned learner only, with launch parameters; SCORM, other orgs and bad endpoints are refused', async () => {
    const pkg = await makePackage('tincan');
    const scorm = await makePackage('scorm');
    // Not assigned yet: 403 like every SCORM learner route.
    await learnerA.post(`/api/learner/xapi/launch/${pkg.publicId}`).send({ endpoint: ENDPOINT }).expect(403);
    await adminA.post(`/api/admin/scorm/${pkg.id}/assign`).send({ user_ids: [fx.A.learner.id], due_date: TEST_DUE() }).expect(200);
    await adminA.post(`/api/admin/scorm/${scorm.id}/assign`).send({ user_ids: [fx.A.learner.id], due_date: TEST_DUE() }).expect(200);

    const { body, q } = await launch(learnerA, pkg.publicId);
    expect(body.standard).toBe('tincan');
    expect(body.url).toMatch(/^\/scorm\/[0-9a-f-]+\/index\.html\?/);
    expect(q.get('endpoint')).toBe(ENDPOINT);
    expect(q.get('auth')).toMatch(/^Basic /);
    expect(JSON.parse(q.get('actor')!).mbox).toBe(`mailto:${fx.A.learner.email}`);
    expect(q.get('registration')).toMatch(/^[0-9a-f-]{36}$/);

    await learnerA.post(`/api/learner/xapi/launch/${scorm.id}`).send({ endpoint: ENDPOINT }).expect(404);
    await learnerB.post(`/api/learner/xapi/launch/${pkg.id}`).send({ endpoint: ENDPOINT }).expect(404);
    await learnerA.post(`/api/learner/xapi/launch/${pkg.id}`).send({ endpoint: 'https://evil.example.com/collect' }).expect(400);
    await anon(app).post(`/api/learner/xapi/launch/${pkg.id}`).send({ endpoint: ENDPOINT }).expect(401);
  });

  it('statements with the launch credential are scored like SCORM, for the launch learner whatever the actor says', async () => {
    const pkg = await makePackage('tincan');
    await adminA.post(`/api/admin/scorm/${pkg.id}/assign`).send({ user_ids: [fx.A.learner.id], due_date: TEST_DUE() }).expect(200);
    const { q } = await launch(learnerA, pkg.id);
    const auth = q.get('auth')!;
    const activity = q.get('activity_id')!;

    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', auth)
      .send(statement(PROGRESSED, activity, { result: { extensions: { 'https://w3id.org/xapi/cmi5/result/extensions/progress': 50 } } }))
      .expect(200);
    let [t] = await dbQuery('SELECT completion_status, progress_measure FROM scorm_tracking WHERE user_id = $1 AND package_id = $2', [fx.A.learner.id, pkg.id]);
    expect(t.completion_status).toBe('incomplete');
    expect(Number(t.progress_measure)).toBeCloseTo(0.5);

    const id = randomUUID();
    await anon(app).put(`/api/xapi/statements?statementId=${id}`).set(V).set('Authorization', auth)
      .send(statement(PASSED, activity)).expect(204);
    [t] = await dbQuery('SELECT completion_status, success_status, score_raw, score_max FROM scorm_tracking WHERE user_id = $1 AND package_id = $2', [fx.A.learner.id, pkg.id]);
    expect(t).toMatchObject({ completion_status: 'completed', success_status: 'passed' });
    expect(Number(t.score_raw)).toBe(92);
    const attempts = await dbQuery('SELECT is_passed FROM scorm_attempts WHERE user_id = $1 AND package_id = $2', [fx.A.learner.id, pkg.id]);
    expect(attempts).toHaveLength(1);

    // Stored like any statement, in A, against the launch and package, never as an External completion.
    const [s] = await dbQuery('SELECT organization_id, connection_id, package_id, user_id, outcome, external_completion_id FROM xapi_statements WHERE statement_id = $1', [id]);
    expect(s).toMatchObject({ organization_id: fx.A.id, connection_id: null, package_id: pkg.id, user_id: fx.A.learner.id, outcome: 'matched', external_completion_id: null });

    // The admin attempts dialog reads them like SCORM attempts.
    const a = await adminA.get(`/api/admin/scorm/${pkg.id}/attempts/${fx.A.learner.id}`).expect(200);
    expect(a.body.attempts[0].is_passed).toBe(true);
  });

  it('a launch credential never writes for another learner or org, and a wrong or expired one is refused', async () => {
    const pkg = await makePackage('tincan');
    const other = await newPerson(adminA, fx.A);
    await adminA.post(`/api/admin/scorm/${pkg.id}/assign`).send({ user_ids: [fx.A.learner.id, other.id], due_date: TEST_DUE() }).expect(200);
    const { q } = await launch(learnerA, pkg.id);
    const auth = q.get('auth')!;
    const activity = q.get('activity_id')!;

    // Actor names the other learner and a B learner: the credential still writes for learnerA only.
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', auth)
      .send(statement(PASSED, activity, { actor: { mbox: `mailto:${other.email}` } })).expect(200);
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', auth)
      .send(statement(PASSED, activity, { actor: { mbox: `mailto:${fx.B.learner.email}` } })).expect(200);
    expect(await dbQuery('SELECT 1 FROM scorm_tracking WHERE user_id = $1 AND package_id = $2', [other.id, pkg.id])).toHaveLength(0);
    expect(await dbQuery('SELECT 1 FROM xapi_statements WHERE package_id = $1 AND organization_id <> $2', [pkg.id, fx.A.id])).toHaveLength(0);

    const decoded = Buffer.from(auth.slice(6), 'base64').toString();
    const [user, secret] = [decoded.slice(0, decoded.indexOf(':')), decoded.slice(decoded.indexOf(':') + 1)];
    const wrong = `Basic ${Buffer.from(`${user}:${secret}x`).toString('base64')}`;
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', wrong).send(statement(PASSED, activity)).expect(401);
    await dbQuery('UPDATE xapi_launches SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [Number(user.slice(2))]);
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', auth).send(statement(PASSED, activity)).expect(401);
  });

  it('cmi5: launch with a one-time fetch URL, LaunchData and a launched statement', async () => {
    const pkg = await makePackage('cmi5');
    await adminA.post(`/api/admin/scorm/${pkg.id}/assign`).send({ user_ids: [fx.A.learner.id], due_date: TEST_DUE() }).expect(200);
    const { body, q } = await launch(learnerA, pkg.id);
    expect(body.standard).toBe('cmi5');
    expect(q.get('auth')).toBeNull();
    const fetchUrl = new URL(q.get('fetch')!);
    const reg = q.get('registration')!;

    const first = await anon(app).post(`/api/xapi/cmi5/fetch${fetchUrl.search}`).expect(200);
    expect(first.body['auth-token']).toBeTruthy();
    const again = await anon(app).post(`/api/xapi/cmi5/fetch${fetchUrl.search}`).expect(200);
    expect(again.body['error-code']).toBe('1');
    const auth = `Basic ${first.body['auth-token']}`;

    const launched = await dbQuery('SELECT 1 FROM xapi_statements WHERE package_id = $1 AND verb_id = $2', [pkg.id, 'http://adlnet.gov/expapi/verbs/launched']);
    expect(launched).toHaveLength(1);
    const ld = await anon(app).get('/api/xapi/activities/state').set(V).set('Authorization', auth)
      .query({ activityId: q.get('activityId'), stateId: 'LMS.LaunchData', registration: reg, agent: q.get('actor') }).expect(200);
    expect(JSON.parse(ld.text)).toMatchObject({ launchMode: 'Normal', moveOn: 'Passed', masteryScore: 0.8 });

    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', auth).send(statement(PASSED, q.get('activityId')!)).expect(200);
    const [t] = await dbQuery('SELECT success_status FROM scorm_tracking WHERE user_id = $1 AND package_id = $2', [fx.A.learner.id, pkg.id]);
    expect(t.success_status).toBe('passed');
  });

  it('State API: put, read, merge and delete for the launch learner; connection credentials and bad requests refused', async () => {
    const pkg = await makePackage('tincan');
    await adminA.post(`/api/admin/scorm/${pkg.id}/assign`).send({ user_ids: [fx.A.learner.id], due_date: TEST_DUE() }).expect(200);
    const { q } = await launch(learnerA, pkg.id);
    const auth = q.get('auth')!;
    const key = { activityId: q.get('activity_id'), stateId: 'resume', registration: q.get('registration') };

    await anon(app).put('/api/xapi/activities/state').query(key).set(V).set('Authorization', auth)
      .set('Content-Type', 'text/plain').send('slide=7').expect(204);
    const got = await anon(app).get('/api/xapi/activities/state').query(key).set(V).set('Authorization', auth).expect(200);
    expect(got.text).toBe('slide=7');

    const jkey = { ...key, stateId: 'bookmark' };
    await anon(app).put('/api/xapi/activities/state').query(jkey).set(V).set('Authorization', auth).send({ a: 1 }).expect(204);
    await anon(app).post('/api/xapi/activities/state').query(jkey).set(V).set('Authorization', auth).send({ b: 2 }).expect(204);
    const merged = await anon(app).get('/api/xapi/activities/state').query(jkey).set(V).set('Authorization', auth).expect(200);
    expect(JSON.parse(merged.text)).toEqual({ a: 1, b: 2 });

    await anon(app).delete('/api/xapi/activities/state').query(key).set(V).set('Authorization', auth).expect(204);
    await anon(app).get('/api/xapi/activities/state').query(key).set(V).set('Authorization', auth).expect(404);
    await anon(app).get('/api/xapi/activities/state').query({ stateId: 'x' }).set(V).set('Authorization', auth).expect(400);
    await anon(app).get('/api/xapi/activities/state').query(key).set(V).expect(401);

    // A provider connection (not a launch) has no State API.
    const c = await adminB.post('/api/admin/integrations/connections').send({ name: uniq('LRS') }).expect(201);
    const connAuth = `Basic ${Buffer.from(`${c.body.connection.clientId}:${c.body.connection.secret}`).toString('base64')}`;
    await anon(app).get('/api/xapi/activities/state').query(key).set(V).set('Authorization', connAuth).expect(403);
    // The state another learner's launch wrote is never visible here.
    expect(await dbQuery('SELECT 1 FROM xapi_state WHERE package_id = $1 AND user_id <> $2', [pkg.id, fx.A.learner.id])).toHaveLength(0);
  });

  it('cmi5 fetch with an unknown token answers the spec error, not a credential', async () => {
    const r = await anon(app).post('/api/xapi/cmi5/fetch?l=999999&t=nope').expect(200);
    expect(r.body['error-code']).toBe('3');
    expect(r.body['auth-token']).toBeUndefined();
  });
});
