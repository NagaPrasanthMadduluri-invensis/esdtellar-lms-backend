import { BadRequestException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';

import { hashPassword } from '@/common/crypto/password.util';
import { XAPI_VERBS } from '@/common/xapi';
import { createOrgScope } from '@/database/org-scope';

import { XapiService, type XapiClient } from './xapi.service';

const scope = createOrgScope(7, 1);
const config = { getOrThrow: () => 'test-secret-0123456789abcdef0123456789' } as any;
const organizations = { getPlatformOrganizationId: () => 1 } as any;
const activity = { record: jest.fn() } as any;
const scormStub = (over: Record<string, jest.Mock> = {}) =>
  ({ xapiLaunchTarget: jest.fn(), currentTracking: jest.fn().mockResolvedValue(null), saveTracking: jest.fn(), ...over }) as any;
const mkStore = (over: Record<string, jest.Mock> = {}) =>
  ({ put: jest.fn().mockResolvedValue(undefined), get: jest.fn().mockResolvedValue(null), delete: jest.fn(), ...over }) as any;

function repo(over: Record<string, jest.Mock> = {}) {
  return {
    insertStatement: jest.fn().mockResolvedValue({ id: 11, created: true }),
    findActiveUserByEmail: jest.fn().mockResolvedValue({ id: 405 }),
    setOutcome: jest.fn(),
    upsertCompletion: jest.fn().mockResolvedValue({ id: 3, course_id: null, hours: '1.50', title: 'Excel Essentials', completed_at: '2026-11-20T10:00:00Z' }),
    createCompanionCourse: jest.fn().mockResolvedValue(99),
    touchConnection: jest.fn(),
    markStored: jest.fn(),
    listPending: jest.fn().mockResolvedValue([]),
    findConnectionByClientIdWithSecret: jest.fn(),
    findActiveConnection: jest.fn(),
    createConnection: jest.fn().mockResolvedValue(5),
    findStatement: jest.fn(),
    findActiveUser: jest.fn(),
    ...over,
  } as any;
}

const client: XapiClient = { connectionId: 2, name: 'LinkedIn Learning', scope, defaultHours: 2, createdBy: 1 };
const stmt = (verb: string, extra: Record<string, unknown> = {}) => ({
  actor: { mbox: 'mailto:aarav@x.com' },
  verb: { id: verb },
  object: { id: 'https://lil/excel', definition: { name: { 'en-US': 'Excel Essentials' } } },
  result: { duration: 'PT1H30M' },
  ...extra,
});

describe('XapiService.receive', () => {
  it('turns a completed statement for a known learner into an External completion with a companion course', async () => {
    const r = repo();
    const s = new XapiService(r, config, organizations, activity, mkStore(), scormStub());
    const ids = await s.receive(client, stmt(XAPI_VERBS.completed));
    expect(ids).toHaveLength(1);
    expect(r.upsertCompletion).toHaveBeenCalledWith(scope, expect.objectContaining({ userId: 405, hours: 1.5, providerName: 'LinkedIn Learning', title: 'Excel Essentials' }));
    expect(r.createCompanionCourse).toHaveBeenCalledWith(scope, expect.objectContaining({ completionId: 3, minutes: 90, assignedBy: 1 }));
    expect(r.setOutcome).toHaveBeenCalledWith(scope, 11, { outcome: 'matched', userId: 405, externalCompletionId: 3 });
  });

  it('does not build a second companion course for a completion that has one', async () => {
    const r = repo({ upsertCompletion: jest.fn().mockResolvedValue({ id: 3, course_id: 50, hours: '1', title: 'x', completed_at: 'y' }) });
    await new XapiService(r, config, organizations, activity, mkStore(), scormStub()).receive(client, stmt(XAPI_VERBS.passed));
    expect(r.createCompanionCourse).not.toHaveBeenCalled();
  });

  it('records an unknown email as unmatched and creates nothing', async () => {
    const r = repo({ findActiveUserByEmail: jest.fn().mockResolvedValue(null) });
    await new XapiService(r, config, organizations, activity, mkStore(), scormStub()).receive(client, stmt(XAPI_VERBS.completed));
    expect(r.upsertCompletion).not.toHaveBeenCalled();
    expect(r.setOutcome).toHaveBeenCalledWith(scope, 11, { outcome: 'unmatched', userId: null, externalCompletionId: null });
  });

  it('ignores other verbs, and matches failed or progressed without a completion', async () => {
    const r = repo();
    const s = new XapiService(r, config, organizations, activity, mkStore(), scormStub());
    await s.receive(client, stmt('http://adlnet.gov/expapi/verbs/experienced'));
    expect(r.setOutcome).toHaveBeenLastCalledWith(scope, 11, expect.objectContaining({ outcome: 'ignored' }));
    await s.receive(client, stmt(XAPI_VERBS.failed));
    expect(r.setOutcome).toHaveBeenLastCalledWith(scope, 11, { outcome: 'matched', userId: 405, externalCompletionId: null });
    expect(r.upsertCompletion).not.toHaveBeenCalled();
  });

  it('is idempotent: a statement id already stored is not acted on again', async () => {
    const r = repo({ insertStatement: jest.fn().mockResolvedValue({ id: 11, created: false }) });
    await new XapiService(r, config, organizations, activity, mkStore(), scormStub()).receive(client, stmt(XAPI_VERBS.completed));
    expect(r.setOutcome).not.toHaveBeenCalled();
    expect(r.upsertCompletion).not.toHaveBeenCalled();
  });

  it('refuses a malformed batch before writing anything, and duplicate ids in one request', async () => {
    const r = repo();
    const s = new XapiService(r, config, organizations, activity, mkStore(), scormStub());
    await expect(s.receive(client, [stmt(XAPI_VERBS.completed), { verb: {} }])).rejects.toBeInstanceOf(BadRequestException);
    const id = '3d4ff3a1-6b8e-4a0b-9c2e-1f2a3b4c5d6e';
    await expect(s.receive(client, [stmt(XAPI_VERBS.completed, { id }), stmt(XAPI_VERBS.completed, { id })])).rejects.toBeInstanceOf(BadRequestException);
    expect(r.insertStatement).not.toHaveBeenCalled();
  });
});

describe('XapiService credentials', () => {
  it('signs a bearer that reads back, and refuses a tampered or expired one', () => {
    const s = new XapiService(repo(), config, organizations, activity, mkStore(), scormStub());
    const t = s.signToken(2, 7);
    expect(s.readToken(t)).toEqual({ connectionId: 2, organizationId: 7 });
    // Tamper a character in the MIDDLE of the signature: the last base64url
    // character can carry ignored padding bits, so changing it may not change the bytes.
    const [payload, sig] = t.split('.');
    const mid = Math.floor(sig.length / 2);
    const tampered = `${payload}.${sig.slice(0, mid)}${sig[mid] === 'A' ? 'B' : 'A'}${sig.slice(mid + 1)}`;
    expect(s.readToken(tampered)).toBeNull();
    expect(s.readToken(s.signToken(2, 7, Date.now() - 2 * 3600 * 1000))).toBeNull();
    expect(s.readToken('garbage')).toBeNull();
  });

  it('accepts the right secret against its hash, and refuses a wrong or revoked one', async () => {
    const hash = await hashPassword('s3cret-value');
    const row = { id: 2, organization_id: 7, name: 'LinkedIn Learning', secret_hash: hash, default_hours: '2.00', created_by: 1, revoked_at: null };
    const r = repo({ findConnectionByClientIdWithSecret: jest.fn().mockResolvedValue(row) });
    const s = new XapiService(r, config, organizations, activity, mkStore(), scormStub());
    const c = await s.authenticateSecret('xapi_abc', 's3cret-value');
    expect(c).toMatchObject({ connectionId: 2, defaultHours: 2 });
    expect(c.scope.organizationId).toBe(7);
    await expect(s.authenticateSecret('xapi_abc', 'wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    r.findConnectionByClientIdWithSecret.mockResolvedValue({ ...row, revoked_at: '2026-12-01' });
    await expect(s.authenticateSecret('xapi_abc', 's3cret-value')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('only grants client_credentials', async () => {
    const s = new XapiService(repo(), config, organizations, activity, mkStore(), scormStub());
    await expect(s.issueToken('password', 'a', 'b')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('stores only a hash of a new secret and returns the secret once', async () => {
    const r = repo();
    const out = await new XapiService(r, config, organizations, activity, mkStore(), scormStub()).createConnection(scope, { userId: 1 } as any, { name: ' LinkedIn Learning ' });
    expect(out.connection.secret.length).toBeGreaterThan(30);
    const saved = r.createConnection.mock.calls[0][1];
    expect(saved.name).toBe('LinkedIn Learning');
    expect(saved.secretHash).not.toContain(out.connection.secret);
    expect(out.connection.clientId).toMatch(/^xapi_[0-9a-f]{24}$/);
  });
});

describe('XapiService.matchStatement', () => {
  it('re-processes an unmatched statement for the chosen person, and refuses anything else', async () => {
    const raw = { id: '3d4ff3a1-6b8e-4a0b-9c2e-1f2a3b4c5d6e', ...stmt(XAPI_VERBS.completed) };
    const r = repo({
      findStatement: jest.fn().mockResolvedValue({ id: 11, outcome: 'unmatched', connection_id: 2, r2_key: 'k', raw_pending: raw, connection_name: 'LinkedIn Learning', default_hours: null, created_by: 1 }),
      findActiveUser: jest.fn().mockResolvedValue({ id: 412 }),
    });
    const s = new XapiService(r, config, organizations, activity, mkStore(), scormStub());
    await s.matchStatement(scope, { userId: 1 } as any, 11, 412);
    expect(r.setOutcome).toHaveBeenCalledWith(scope, 11, { outcome: 'matched', userId: 412, externalCompletionId: 3 });
    r.findStatement.mockResolvedValue({ id: 11, outcome: 'matched', connection_id: 2, r2_key: 'k', raw_pending: raw, connection_name: 'x', default_hours: null, created_by: 1 });
    await expect(s.matchStatement(scope, { userId: 1 } as any, 11, 412)).rejects.toBeInstanceOf(UnprocessableEntityException);
  });
});

describe('XapiService raw statement storage (R1, R2)', () => {
  const id = '3d4ff3a1-6b8e-4a0b-9c2e-1f2a3b4c5d6e';

  it('stores the raw statement at xapi/<org>/<yyyy>/<mm>/<id>.json and clears the pending copy', async () => {
    const r = repo();
    const store = mkStore();
    await new XapiService(r, config, organizations, activity, store, scormStub()).receive(client, stmt(XAPI_VERBS.completed, { id }));
    const key = r.insertStatement.mock.calls[0][1].r2Key;
    expect(key).toMatch(new RegExp(`^xapi/7/\\d{4}/\\d{2}/${id}\\.json$`));
    expect(store.put).toHaveBeenCalledWith(key, expect.objectContaining({ id }));
    expect(r.markStored).toHaveBeenCalledWith(11);
  });

  it('still records the completion when the store throws, and keeps the statement pending', async () => {
    const r = repo();
    const store = mkStore({ put: jest.fn().mockRejectedValue(new Error('R2 down')) });
    const ids = await new XapiService(r, config, organizations, activity, store, scormStub()).receive(client, stmt(XAPI_VERBS.completed, { id }));
    expect(ids).toEqual([id]);
    expect(r.upsertCompletion).toHaveBeenCalled();
    expect(r.setOutcome).toHaveBeenCalledWith(scope, 11, expect.objectContaining({ outcome: 'matched', externalCompletionId: 3 }));
    expect(r.markStored).not.toHaveBeenCalled();
  });

  it('flushes pending statements later, and stops at the first failure', async () => {
    const pending = [
      { id: 1, r2_key: `xapi/7/2026/12/${id}.json`, raw_pending: { id } },
      { id: 2, r2_key: 'xapi/7/2026/12/00000000-0000-4000-8000-000000000000.json', raw_pending: { id: 'x' } },
    ];
    const r = repo({ listPending: jest.fn().mockResolvedValue(pending) });
    const ok = new XapiService(r, config, organizations, activity, mkStore(), scormStub());
    expect(await ok.flushPending()).toBe(2);
    expect(r.markStored).toHaveBeenCalledTimes(2);
    const r2 = repo({ listPending: jest.fn().mockResolvedValue(pending) });
    const failing = mkStore({ put: jest.fn().mockRejectedValue(new Error('down')) });
    expect(await new XapiService(r2, config, organizations, activity, failing, scormStub()).flushPending()).toBe(0);
    expect(failing.put).toHaveBeenCalledTimes(1);
  });

  it('reads the raw statement from the store once it is no longer pending, and says so when the store is down', async () => {
    const raw = { id, ...stmt(XAPI_VERBS.completed) };
    const row = { id: 11, statement_id: id, outcome: 'matched', connection_id: 2, r2_key: 'k', raw_pending: null, connection_name: 'LinkedIn Learning',
      verb_id: XAPI_VERBS.completed, activity_id: 'a', activity_name: null, actor_email: 'aarav@x.com', received_at: 'now', user_id: 405, external_completion_id: 3, default_hours: null, created_by: 1 };
    const r = repo({ findStatement: jest.fn().mockResolvedValue(row) });
    const out = await new XapiService(r, config, organizations, activity, mkStore({ get: jest.fn().mockResolvedValue(raw) }), scormStub()).getStatement(scope, 11);
    expect(out.statement).toMatchObject({ storedInR2: true, raw });
    await expect(new XapiService(r, config, organizations, activity, mkStore({ get: jest.fn().mockRejectedValue(new Error('down')) }), scormStub()).getStatement(scope, 11))
      .rejects.toThrow('The statement store is unavailable');
  });
});

describe('XapiService: launched xAPI packages (0091)', () => {
  const launchRepo = (row: Record<string, unknown> = {}) => {
    const store: Record<string, unknown> = { hash: 'pending' };
    const r = repo({
      createLaunch: jest.fn().mockImplementation(async (_s: unknown, input: { registration: string }) => { store.reg = input.registration; return 31; }),
      setLaunchSecretHash: jest.fn().mockImplementation((_id: number, h: string) => { store.hash = h; }),
      deleteExpiredLaunches: jest.fn().mockResolvedValue(undefined),
      putState: jest.fn(),
      getState: jest.fn().mockResolvedValue(null),
      useFetch: jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
      findLaunch: jest.fn().mockImplementation(async () => ({
        id: 31, organization_id: 7, user_id: 405, package_id: 12, registration: store.reg ?? '11111111-1111-4111-8111-111111111111',
        secret_hash: store.hash, fetch_hash: store.fetch ?? null, fetch_used_at: null,
        expires_at: new Date(Date.now() + 3600_000).toISOString(), activity_id: 'http://a/course', package_title: 'Data Storytelling',
        standard: 'tincan', ...row,
      })),
    });
    return { r, store };
  };
  const user = { userId: 405, email: 'aarav@x.com', firstName: 'Aarav', lastName: 'Mehta' };
  const pkg = (standard: string) => ({ id: 12, title: 'Data Storytelling', standard, entry_point: 'index.html', package_dir: 'dir-1', activity_id: 'http://a/course', cmi5_move_on: 'Passed', cmi5_mastery_score: '0.800' });

  it('a Tin Can launch is gated by ScormService and its credential writes for that learner and package only', async () => {
    const { r } = launchRepo();
    const scorm = scormStub({ xapiLaunchTarget: jest.fn().mockResolvedValue(pkg('tincan')) });
    const s = new XapiService(r, config, organizations, activity, mkStore(), scorm);
    const out = await s.launch(scope, user, 12, 'https://api.x.com/api/xapi');
    expect(scorm.xapiLaunchTarget).toHaveBeenCalledWith(scope, 405, 12);
    expect(out.launch.url.startsWith('/scorm/dir-1/index.html?')).toBe(true);
    const q = new URLSearchParams(out.launch.url.split('?')[1]);
    expect(q.get('endpoint')).toBe('https://api.x.com/api/xapi/');
    const decoded = Buffer.from(q.get('auth')!.replace('Basic ', ''), 'base64').toString();
    const [u, secret] = [decoded.slice(0, decoded.indexOf(':')), decoded.slice(decoded.indexOf(':') + 1)];
    expect(u).toBe('lx31');
    const c = await s.authenticateLaunch(u, secret);
    expect(c.launch).toMatchObject({ id: 31, userId: 405, packageId: 12 });
    expect(c.connectionId).toBeNull();
    await expect(s.authenticateLaunch(u, secret + 'x')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('an expired launch is refused', async () => {
    const { r } = launchRepo({ expires_at: new Date(Date.now() - 1000).toISOString() });
    const s = new XapiService(r, config, organizations, activity, mkStore(), scormStub({ xapiLaunchTarget: jest.fn().mockResolvedValue(pkg('tincan')) }));
    const out = await s.launch(scope, user, 12, 'https://api.x.com/api/xapi/');
    const decoded = Buffer.from(new URLSearchParams(out.launch.url.split('?')[1]).get('auth')!.slice(6), 'base64').toString();
    await expect(s.authenticateLaunch('lx31', decoded.split(':')[1])).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refuses an endpoint that is not this LRS', async () => {
    const { r } = launchRepo();
    const s = new XapiService(r, config, organizations, activity, mkStore(), scormStub({ xapiLaunchTarget: jest.fn().mockResolvedValue(pkg('tincan')) }));
    await expect(s.launch(scope, user, 12, 'https://evil.com/collect')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a statement from the launch is scored by ScormService.saveTracking, for the launch learner whatever the actor says', async () => {
    const { r } = launchRepo();
    const scorm = scormStub({ xapiLaunchTarget: jest.fn().mockResolvedValue(pkg('tincan')) });
    const s = new XapiService(r, config, organizations, activity, mkStore(), scorm);
    const launchClient: XapiClient = { connectionId: null, name: 'Data Storytelling', scope, defaultHours: null, createdBy: null,
      launch: { id: 31, userId: 405, packageId: 12, registration: 'reg', activityId: 'http://a/course' } };
    await s.receive(launchClient, stmt(XAPI_VERBS.passed, { actor: { mbox: 'mailto:someone-else@x.com' }, result: { score: { scaled: 0.9 }, success: true, duration: 'PT10M' } }));
    expect(r.insertStatement).toHaveBeenCalledWith(scope, expect.objectContaining({ connectionId: null, launchId: 31, packageId: 12 }));
    expect(r.setOutcome).toHaveBeenCalledWith(scope, 11, { outcome: 'matched', userId: 405, externalCompletionId: null });
    expect(scorm.saveTracking).toHaveBeenCalledWith(scope, 405, 12, { cmi_data: expect.objectContaining({ completion_status: 'completed', success_status: 'passed', score: { raw: 90, max: 100 } }) });
    expect(r.upsertCompletion).not.toHaveBeenCalled();
  });

  it('cmi5: the launch writes LaunchData and a launched statement, and the fetch URL works exactly once', async () => {
    const { r, store } = launchRepo({ standard: 'cmi5' });
    const scorm = scormStub({ xapiLaunchTarget: jest.fn().mockResolvedValue(pkg('cmi5')) });
    const s = new XapiService(r, config, organizations, activity, mkStore(), scorm);
    const out = await s.launch(scope, user, 12, 'https://api.x.com/api/xapi/');
    expect(r.putState).toHaveBeenCalledWith(scope, expect.objectContaining({ stateId: 'LMS.LaunchData', userId: 405, packageId: 12 }), expect.stringContaining('"moveOn":"Passed"'), 'application/json');
    expect(r.insertStatement).toHaveBeenCalledWith(scope, expect.objectContaining({ verbId: 'http://adlnet.gov/expapi/verbs/launched', launchId: 31 }));
    const fetchUrl = new URL(new URLSearchParams(out.launch.url.split('?')[1]).get('fetch')!);
    store.fetch = r.createLaunch.mock.calls[0][1].fetchHash;
    const first = await s.cmi5Fetch(Number(fetchUrl.searchParams.get('l')), fetchUrl.searchParams.get('t')!);
    expect(first).toHaveProperty('auth-token');
    const decoded = Buffer.from((first as unknown as Record<string, string>)['auth-token'], 'base64').toString();
    expect((await s.authenticateLaunch('lx31', decoded.split(':')[1])).launch?.userId).toBe(405);
    expect(await s.cmi5Fetch(31, fetchUrl.searchParams.get('t')!)).toMatchObject({ 'error-code': '1' });
    expect(await s.cmi5Fetch(31, 'wrong')).toMatchObject({ 'error-code': '3' });
  });

  it('the State API is for launched packages only, keyed to the launch learner', async () => {
    const { r } = launchRepo();
    const s = new XapiService(r, config, organizations, activity, mkStore(), scormStub());
    await expect(s.putState(client, { activityId: 'a', stateId: 's' }, 'x', 'text/plain', false)).rejects.toThrow(/launched packages only/);
    const launchClient: XapiClient = { connectionId: null, name: 'P', scope, defaultHours: null, createdBy: null,
      launch: { id: 31, userId: 405, packageId: 12, registration: 'reg', activityId: 'a' } };
    await s.putState(launchClient, { activityId: 'a', stateId: 'resume', registration: 'reg' }, 'page=4', 'text/plain', false);
    expect(r.putState).toHaveBeenCalledWith(scope, { userId: 405, packageId: 12, activityId: 'a', registration: 'reg', stateId: 'resume' }, 'page=4', 'text/plain');
  });
});
