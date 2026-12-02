/**
 * xAPI receive (0090, CONTEXT.md xAPI connection / Statement / External
 * completion / Unmatched statement): Spectra LMS as a Learning Record Store.
 * A provider authenticates as ONE connection (bearer token or HTTP Basic) and
 * every statement it sends lands in that connection's organisation. Completed
 * or passed for an active learner becomes an External completion with hours;
 * an unknown email waits as unmatched for an Admin. Never a new account.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { anon, dbQuery, fixtures, RUNTIME, signIn, uniq, type Agent } from './helpers';
import { limitedAdmin } from './support/6';

const COMPLETED = 'http://adlnet.gov/expapi/verbs/completed';
const V = { 'X-Experience-API-Version': '1.0.3' };

const statement = (email: string, over: Record<string, unknown> = {}) => ({
  actor: { mbox: `mailto:${email}`, objectType: 'Agent' },
  verb: { id: COMPLETED, display: { 'en-US': 'completed' } },
  object: { id: `https://www.linkedin.com/learning/${uniq('course')}`, definition: { name: { 'en-US': 'Excel Essentials' } } },
  result: { completion: true, duration: 'PT1H30M', score: { scaled: 0.9 } },
  timestamp: '2026-11-20T10:00:00Z',
  ...over,
});
const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

describe('xAPI receive', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let learnerA: Agent;
  let conn: { id: number; clientId: string; secret: string };
  let connB: { id: number; clientId: string; secret: string };

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    learnerA = await signIn(app, fx.A.learner);
    const a = await adminA.post('/api/admin/integrations/connections').send({ name: 'LinkedIn Learning', default_hours: 2 }).expect(201);
    conn = a.body.connection;
    const b = await adminB.post('/api/admin/integrations/connections').send({ name: 'Other LRS' }).expect(201);
    connB = b.body.connection;
  });
  afterAll(async () => {
    await app.close();
  });

  it('creating a connection returns the secret once and stores only a hash; listing never shows it', async () => {
    expect(conn.clientId).toMatch(/^xapi_[0-9a-f]{24}$/);
    expect(conn.secret.length).toBeGreaterThan(30);
    const [row] = await dbQuery<{ secret_hash: string }>('SELECT secret_hash FROM xapi_connections WHERE id = $1', [conn.id]);
    expect(row.secret_hash).not.toContain(conn.secret);
    const list = await adminA.get('/api/admin/integrations/connections').expect(200);
    expect(JSON.stringify(list.body)).not.toContain(conn.secret);
    expect(list.body.connections.find((c: any) => c.id === conn.id)).toMatchObject({ name: 'LinkedIn Learning', defaultHours: 2 });
  });

  it('GET /xapi/about answers the version without credentials', async () => {
    const r = await anon(app).get('/api/xapi/about').expect(200);
    expect(r.body.version).toContain('1.0.3');
    expect(r.headers['x-experience-api-version']).toBe('1.0.3');
  });

  it('token flow: client credentials (form) give a bearer that posts statements; a wrong secret is refused', async () => {
    await anon(app).post('/api/xapi/oauth/token').type('form')
      .send({ grant_type: 'client_credentials', client_id: conn.clientId, client_secret: 'wrong' }).expect(401);
    await anon(app).post('/api/xapi/oauth/token').send({ grant_type: 'password', client_id: conn.clientId, client_secret: conn.secret }).expect(400);
    const t = await anon(app).post('/api/xapi/oauth/token').type('form')
      .send({ grant_type: 'client_credentials', client_id: conn.clientId, client_secret: conn.secret }).expect(200);
    expect(t.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
    const s = statement(fx.A.learner.email.toUpperCase());
    const r = await anon(app).post('/api/xapi/statements').set(V).set('Authorization', `Bearer ${t.body.access_token}`).send(s).expect(200);
    expect(r.body).toHaveLength(1);
    const [row] = await dbQuery<{ outcome: string; user_id: number; external_completion_id: number | null }>(
      'SELECT outcome, user_id, external_completion_id FROM xapi_statements WHERE statement_id = $1', [r.body[0]]);
    expect(row).toMatchObject({ outcome: 'matched', user_id: fx.A.learner.id });
    expect(row.external_completion_id).not.toBeNull();
    // Basic auth on the token endpoint works too.
    await anon(app).post('/api/xapi/oauth/token').set('Authorization', basic(conn.clientId, conn.secret))
      .send({ grant_type: 'client_credentials' }).expect(200);
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', 'Bearer forged.token').send(s).expect(401);
  });

  it('Basic flow, PUT with statementId (204), idempotent on the id, and a bad version header is refused', async () => {
    const id = randomUUID();
    const s = statement(fx.A.learner.email, { id });
    await anon(app).put(`/api/xapi/statements?statementId=${id}`).set('Authorization', basic(conn.clientId, conn.secret)).send(s)
      .set('X-Experience-API-Version', '2.0.0').expect(400);
    await anon(app).put(`/api/xapi/statements?statementId=${id}`).set(V).set('Authorization', basic(conn.clientId, conn.secret)).send(s).expect(204);
    await anon(app).put(`/api/xapi/statements?statementId=${id}`).set(V).set('Authorization', basic(conn.clientId, conn.secret)).send(s).expect(204);
    const rows = await dbQuery('SELECT id FROM xapi_statements WHERE statement_id = $1', [id]);
    expect(rows).toHaveLength(1);
    await anon(app).post('/api/xapi/statements').set(V).send(s).expect(401);
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(conn.clientId, conn.secret)).send({ verb: {} }).expect(400);
  });

  it('a completion reaches the learner under External completions, carries hours, and stays out of My Courses', async () => {
    const title = uniq('Data Storytelling');
    const s = statement(fx.A.learner.email, { object: { id: `https://lil/${uniq('ds')}`, definition: { name: { 'en-US': title } } } });
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(conn.clientId, conn.secret)).send([s]).expect(200);
    const mine = await learnerA.get('/api/learner/external-completions').expect(200);
    const c = mine.body.completions.find((x: any) => x.title === title);
    expect(c).toMatchObject({ provider: 'LinkedIn Learning', hours: 1.5, score: 90 });
    const courses = await learnerA.get('/api/learner/courses').expect(200);
    expect(JSON.stringify(courses.body)).not.toContain(title);
    const [lesson] = await dbQuery<{ duration_minutes: number }>(
      `SELECT l.duration_minutes FROM courses co JOIN lessons l ON l.course_id = co.id
        WHERE co.xapi_completion_id = (SELECT id FROM external_completions WHERE title = $1)`, [title]);
    expect(lesson.duration_minutes).toBe(90);
    const certs = await dbQuery(
      'SELECT ct.id FROM certificates ct JOIN courses co ON co.id = ct.course_id WHERE co.name = $1', [title]);
    expect(certs).toHaveLength(0);
  });

  it('an unknown email waits as unmatched; the admin matches it to a person, or discards another', async () => {
    const ghost = `${uniq('ghost')}@nowhere.test`;
    const one = statement(ghost);
    const two = statement(ghost);
    const r = await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(conn.clientId, conn.secret)).send([one, two]).expect(200);
    const users = await dbQuery('SELECT id FROM users WHERE email = $1', [ghost]);
    expect(users).toHaveLength(0);
    const list = await adminA.get('/api/admin/integrations/statements?outcome=unmatched').expect(200);
    const mine = list.body.statements.filter((s: any) => r.body.includes(s.statementId));
    expect(mine).toHaveLength(2);
    await adminA.post(`/api/admin/integrations/statements/${mine[0].id}/match`).send({ user_id: fx.A.learner2.id }).expect(200);
    await adminA.post(`/api/admin/integrations/statements/${mine[1].id}/discard`).expect(200);
    const after = await dbQuery<{ outcome: string; user_id: number | null }>(
      'SELECT outcome, user_id FROM xapi_statements WHERE id = ANY($1) ORDER BY id', [[mine[0].id, mine[1].id].sort((a, b) => a - b)]);
    expect(after.map((a) => a.outcome).sort()).toEqual(['discarded', 'matched']);
    await adminA.post(`/api/admin/integrations/statements/${mine[0].id}/match`).send({ user_id: fx.A.learner2.id }).expect(422);
    // A person from another organisation cannot be the match.
    const third = await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(conn.clientId, conn.secret)).send(statement(ghost)).expect(200);
    const [st] = await dbQuery<{ id: number }>('SELECT id FROM xapi_statements WHERE statement_id = $1', [third.body[0]]);
    await adminA.post(`/api/admin/integrations/statements/${st.id}/match`).send({ user_id: fx.B.learner.id }).expect(404);
  });

  it('organisation isolation: B credentials never write into A, and B never sees A statements or connections', async () => {
    const r = await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(connB.clientId, connB.secret))
      .send(statement(fx.A.learner.email)).expect(200);
    const [row] = await dbQuery<{ organization_id: number; outcome: string }>('SELECT organization_id, outcome FROM xapi_statements WHERE statement_id = $1', [r.body[0]]);
    expect(row).toEqual({ organization_id: fx.B.id, outcome: 'unmatched' });
    const bList = await adminB.get('/api/admin/integrations/statements').expect(200);
    expect(bList.body.statements.every((s: any) => s.connectionId === connB.id)).toBe(true);
    const bConns = await adminB.get('/api/admin/integrations/connections').expect(200);
    expect(bConns.body.connections.map((c: any) => c.id)).not.toContain(conn.id);
    const [aStmt] = await dbQuery<{ id: number }>('SELECT id FROM xapi_statements WHERE organization_id = $1 LIMIT 1', [fx.A.id]);
    await adminB.post(`/api/admin/integrations/statements/${aStmt.id}/discard`).expect(404);
    await adminB.post(`/api/admin/integrations/connections/${conn.id}/revoke`).expect(404);
  });

  it('permissions: a learner gets 403, and so does an admin role without manage_integrations; the learner route is own-only', async () => {
    await learnerA.get('/api/admin/integrations/connections').expect(403);
    const { agent } = await limitedAdmin(app, adminA, fx.A, ['view_reports']);
    await agent.get('/api/admin/integrations/connections').expect(403);
    await agent.post('/api/admin/integrations/connections').send({ name: 'x' }).expect(403);
    await agent.get('/api/admin/integrations/statements').expect(403);
    await adminA.get('/api/learner/external-completions').expect(403);
    const learner2 = await signIn(app, fx.A.learner2);
    const theirs = await learner2.get('/api/learner/external-completions').expect(200);
    const mine = await learnerA.get('/api/learner/external-completions').expect(200);
    const ids = new Set(mine.body.completions.map((c: any) => c.id));
    expect(theirs.body.completions.some((c: any) => ids.has(c.id))).toBe(false);
    await adminA.post('/api/admin/integrations/connections').send({ name: '' }).expect(400);
    await adminA.get('/api/admin/integrations/statements?outcome=bogus').expect(400);
  });

  it('revoking a connection stops its secret and its bearer tokens', async () => {
    const made = await adminA.post('/api/admin/integrations/connections').send({ name: uniq('Temp') }).expect(201);
    const c = made.body.connection;
    const t = await anon(app).post('/api/xapi/oauth/token').send({ grant_type: 'client_credentials', client_id: c.clientId, client_secret: c.secret }).expect(200);
    await adminA.post(`/api/admin/integrations/connections/${c.id}/revoke`).expect(200);
    await adminA.post(`/api/admin/integrations/connections/${c.id}/revoke`).expect(409);
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(c.clientId, c.secret)).send(statement(fx.A.learner.email)).expect(401);
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', `Bearer ${t.body.access_token}`).send(statement(fx.A.learner.email)).expect(401);
    const acts = await dbQuery('SELECT type FROM activity_log WHERE organization_id = $1 AND type IN ($2, $3)', [fx.A.id, 'xapi_connection_created', 'xapi_connection_revoked']);
    expect(acts.length).toBeGreaterThanOrEqual(2);
  });

  it('raw statements go to the store at xapi/<org>/<yyyy>/<mm>/<id>.json; Postgres keeps only the index row', async () => {
    const id = randomUUID();
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(conn.clientId, conn.secret))
      .send(statement(fx.A.learner.email, { id })).expect(200);
    const [row] = await dbQuery<{ id: number; r2_key: string; raw_pending: unknown }>(
      'SELECT id, r2_key, raw_pending FROM xapi_statements WHERE statement_id = $1', [id]);
    expect(row.r2_key).toMatch(new RegExp(`^xapi/${fx.A.id}/\\d{4}/\\d{2}/${id}\\.json$`));
    expect(row.raw_pending).toBeNull();
    const file = join(RUNTIME, 'uploads', row.r2_key);
    expect(JSON.parse(readFileSync(file, 'utf8')).id).toBe(id);

    // The admin opens it: the raw JSON comes back from the store.
    const one = await adminA.get(`/api/admin/integrations/statements/${row.id}`).expect(200);
    expect(one.body.statement).toMatchObject({ statementId: id, storedInR2: true });
    expect(one.body.statement.raw.id).toBe(id);
    await adminB.get(`/api/admin/integrations/statements/${row.id}`).expect(404);
    await learnerA.get(`/api/admin/integrations/statements/${row.id}`).expect(403);
  });

  it('a statement left pending (store was down) is served from the pending copy, then flushed on the next request', async () => {
    const id = randomUUID();
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(conn.clientId, conn.secret))
      .send(statement(fx.A.learner.email, { id })).expect(200);
    const [row] = await dbQuery<{ id: number; r2_key: string }>('SELECT id, r2_key FROM xapi_statements WHERE statement_id = $1', [id]);
    const file = join(RUNTIME, 'uploads', row.r2_key);
    // Simulate the outage after the fact: the object never arrived, the JSON is pending.
    rmSync(file);
    await dbQuery(`UPDATE xapi_statements SET raw_pending = $2::jsonb WHERE id = $1`, [row.id, JSON.stringify({ id, pending: true })]);
    const one = await adminA.get(`/api/admin/integrations/statements/${row.id}`).expect(200);
    expect(one.body.statement).toMatchObject({ storedInR2: false });
    // Any next statement triggers the flush.
    await anon(app).post('/api/xapi/statements').set(V).set('Authorization', basic(conn.clientId, conn.secret))
      .send(statement(fx.A.learner.email)).expect(200);
    for (let i = 0; i < 20 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ id, pending: true });
    const [after] = await dbQuery<{ raw_pending: unknown }>('SELECT raw_pending FROM xapi_statements WHERE id = $1', [row.id]);
    expect(after.raw_pending).toBeNull();
  });
});
