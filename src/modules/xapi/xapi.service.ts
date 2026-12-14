import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { hashPassword, verifyPassword } from '@/common/crypto/password.util';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import {
  COMPLETING_VERBS,
  hoursFor,
  outcomeFor,
  parseStatement,
  StatementError,
  XAPI_OUTCOMES,
  type ParsedStatement,
} from '@/common/xapi';
import {
  cmi5LaunchData,
  cmi5LaunchQuery,
  CMI5_VERBS,
  LAUNCH_HOURS,
  resultOf,
  statementToCmi,
  tincanLaunchQuery,
  withQuery,
} from '@/common/xapi-package';
import { createOrgScope, type OrgScope } from '@/database/org-scope';
import { ScormService } from '@/modules/scorm/scorm.service';
import { ActivityService } from '@/modules/activity/activity.service';
import { OrganizationsService } from '@/modules/organizations/organizations.service';

import { statementKey, XAPI_STATEMENT_STORE, type XapiStatementStore } from './storage/xapi-statement-store';
import { XapiRepository, type ConnectionSecretRow } from './xapi.repository';

/** The connection an LRS request was authenticated as, and the scope it writes into. */
export interface XapiClient {
  /** Null for a launched xAPI package (0091), which carries `launch` instead. */
  connectionId: number | null;
  name: string;
  scope: OrgScope;
  defaultHours: number | null;
  createdBy: number | null;
  /** Set when the caller is a launched xAPI package: ONE learner + ONE package + org (0091). */
  launch?: { id: number; userId: number; packageId: number; registration: string; activityId: string | null };
}

/** Bearer tokens from `POST /xapi/oauth/token` live one hour. */
export const XAPI_TOKEN_SECONDS = 3600;
/** At most this many statements in one POST. */
export const XAPI_MAX_BATCH = 100;
/** Pending raw statements moved to R2 after each request (decision R2). */
export const XAPI_FLUSH_BATCH = 25;

/**
 * xAPI receive (0090, BACKEND_STRUCTURE §10.72). Spectra LMS as a Learning
 * Record Store: outside providers (LinkedIn Learning first) send statements;
 * Spectra stores each one as sent and acts on completed, passed, failed and
 * progressed for a learner it can match by email. It never creates accounts.
 */
@Injectable()
export class XapiService {
  private readonly logger = new Logger('Xapi');

  constructor(
    private readonly repository: XapiRepository,
    private readonly config: ConfigService,
    private readonly organizations: OrganizationsService,
    private readonly activity: ActivityService,
    @Inject(XAPI_STATEMENT_STORE) private readonly store: XapiStatementStore,
    private readonly scorm: ScormService,
  ) {}

  /* ===================== credentials ===================== */

  private secretKey(): string {
    return `xapi:${this.config.getOrThrow<string>('auth.jwtSecret')}`;
  }

  /** A short-lived bearer naming the connection and organisation, HMAC-signed. */
  signToken(connectionId: number, organizationId: number, now = Date.now()): string {
    const payload = Buffer.from(
      JSON.stringify({ c: connectionId, o: organizationId, exp: Math.floor(now / 1000) + XAPI_TOKEN_SECONDS }),
    ).toString('base64url');
    const sig = createHmac('sha256', this.secretKey()).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  /** The connection a bearer names, or null when forged, expired or malformed. */
  readToken(token: string, now = Date.now()): { connectionId: number; organizationId: number } | null {
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expected = createHmac('sha256', this.secretKey()).update(payload).digest();
    let given: Buffer;
    try {
      given = Buffer.from(sig, 'base64url');
    } catch {
      return null;
    }
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { c: number; o: number; exp: number };
      if (!Number.isInteger(body.c) || !Number.isInteger(body.o) || body.exp * 1000 < now) return null;
      return { connectionId: body.c, organizationId: body.o };
    } catch {
      return null;
    }
  }

  private toClient(row: ConnectionSecretRow): XapiClient {
    return {
      connectionId: row.id,
      name: row.name,
      scope: createOrgScope(row.organization_id, this.organizations.getPlatformOrganizationId()),
      defaultHours: row.default_hours === null ? null : Number(row.default_hours),
      createdBy: row.created_by,
    };
  }

  /** client_id + secret, as the token endpoint and HTTP Basic both present them. */
  async authenticateSecret(clientId: string, secret: string): Promise<XapiClient> {
    const row = clientId ? await this.repository.findConnectionByClientIdWithSecret(clientId) : null;
    if (!row || row.revoked_at || !secret || !verifyPassword(secret, row.secret_hash)) {
      throw new UnauthorizedException('Unknown or revoked xAPI credentials.');
    }
    return this.toClient(row);
  }

  async authenticateBearer(token: string): Promise<XapiClient> {
    const claim = this.readToken(token);
    const row = claim ? await this.repository.findActiveConnection(claim.organizationId, claim.connectionId) : null;
    if (!row) throw new UnauthorizedException('The access token is invalid, expired or revoked.');
    return this.toClient(row);
  }

  /** OAuth 2.0 client credentials grant. */
  async issueToken(grantType: string | undefined, clientId: string, secret: string) {
    if (grantType !== 'client_credentials') {
      throw new BadRequestException('grant_type must be client_credentials.');
    }
    const client = await this.authenticateSecret(clientId, secret);
    return {
      access_token: this.signToken(client.connectionId!, client.scope.organizationId),
      token_type: 'Bearer',
      expires_in: XAPI_TOKEN_SECONDS,
    };
  }

  /* ===================== statements ===================== */

  /**
   * Store and act on one or more statements. Returns their ids in order, as
   * the xAPI spec asks of a POST. A statement id already received for this
   * organisation is not stored twice (idempotent); a malformed statement fails
   * the whole batch before anything is written.
   */
  async receive(client: XapiClient, body: unknown, statementIdFromQuery?: string | null): Promise<string[]> {
    const items = Array.isArray(body) ? body : [body];
    if (items.length === 0) throw new BadRequestException('No statements in the request.');
    if (items.length > XAPI_MAX_BATCH) {
      throw new BadRequestException(`At most ${XAPI_MAX_BATCH} statements per request.`);
    }
    if (statementIdFromQuery && items.length !== 1) {
      throw new BadRequestException('PUT takes exactly one statement.');
    }
    let parsed: ParsedStatement[];
    try {
      parsed = items.map((s) => parseStatement(s, statementIdFromQuery ?? null));
    } catch (e) {
      if (e instanceof StatementError) throw new BadRequestException(e.message);
      throw e;
    }
    if (new Set(parsed.map((p) => p.statementId)).size !== parsed.length) {
      throw new BadRequestException('Two statements in one request share an id.');
    }

    if (client.launch) return this.receiveFromLaunch(client, parsed);

    const ids: string[] = [];
    const now = new Date();
    for (const p of parsed) {
      const r2Key = statementKey(client.scope.organizationId, p.statementId, now);
      const stored = await this.repository.insertStatement(client.scope, {
        connectionId: client.connectionId,
        statementId: p.statementId,
        verbId: p.verbId,
        activityId: p.activityId,
        activityName: p.activityName,
        actorEmail: p.actorEmail,
        r2Key,
        raw: p.raw,
      });
      if (stored.created) {
        const userId = p.actorEmail ? (await this.repository.findActiveUserByEmail(client.scope, p.actorEmail))?.id ?? null : null;
        // The completion is recorded BEFORE the raw JSON goes to R2, so a
        // storage outage can never cost a learner their completion (R2).
        await this.act(client, stored.id, p, userId);
        await this.storeRaw(stored.id, r2Key, p.raw);
      }
      ids.push(p.statementId);
    }
    if (client.connectionId !== null) await this.repository.touchConnection(client.scope, client.connectionId);
    void this.flushPending();
    return ids;
  }

  /** Upload one raw statement and clear its pending copy; on failure it stays pending. */
  private async storeRaw(id: number, key: string, raw: Record<string, unknown>): Promise<boolean> {
    try {
      await this.store.put(key, raw);
      await this.repository.markStored(id);
      return true;
    } catch (error) {
      this.logger.warn(`Raw xAPI statement ${id} kept pending, storage unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * Move statements left pending while R2 was down (decision R2). Runs after
   * every request and stops at the first failure, so an outage costs one
   * attempt per request rather than one per pending row. Never throws.
   */
  async flushPending(limit = XAPI_FLUSH_BATCH): Promise<number> {
    let moved = 0;
    try {
      for (const row of await this.repository.listPending(limit)) {
        if (!(await this.storeRaw(row.id, row.r2_key, row.raw_pending))) break;
        moved += 1;
      }
    } catch (error) {
      this.logger.warn(`Pending xAPI flush failed: ${String(error)}`);
    }
    return moved;
  }

  /** The raw JSON: the pending copy if it never reached R2, else R2. */
  private async rawOf(row: { r2_key: string; raw_pending: Record<string, unknown> | null }): Promise<Record<string, unknown>> {
    if (row.raw_pending) return row.raw_pending;
    let raw: Record<string, unknown> | null;
    try {
      raw = await this.store.get(row.r2_key);
    } catch {
      throw new ServiceUnavailableException('The statement store is unavailable right now. Try again shortly.');
    }
    if (!raw) throw new NotFoundException('The stored statement is no longer available.');
    return raw;
  }

  /** Decide the outcome and, for completed or passed, write the External completion. */
  private async act(client: XapiClient, statementRowId: number, p: ParsedStatement, userId: number | null) {
    const outcome = outcomeFor(p.verbId, userId !== null);
    let completionId: number | null = null;
    if (outcome === 'matched' && userId !== null && COMPLETING_VERBS.includes(p.verbId)) {
      completionId = await this.complete(client, p, userId);
    }
    await this.repository.setOutcome(client.scope, statementRowId, {
      outcome,
      userId,
      externalCompletionId: completionId,
    });
  }

  private async complete(client: XapiClient, p: ParsedStatement, userId: number): Promise<number> {
    const hours = hoursFor(p.durationHours, client.defaultHours);
    const title = p.activityName ?? p.activityId;
    const row = await this.repository.upsertCompletion(client.scope, {
      userId,
      // Only connection clients reach here: launched packages are scored by receiveFromLaunch.
      connectionId: client.connectionId!,
      activityId: p.activityId,
      title,
      providerName: client.name,
      completedAt: p.occurredAt,
      hours,
      score: p.score,
      passed: p.passed,
    });
    if (row.course_id === null) {
      await this.repository.createCompanionCourse(client.scope, {
        completionId: row.id,
        userId,
        title: row.title,
        providerName: client.name,
        minutes: Math.round(Number(row.hours) * 60),
        completedAt: row.completed_at,
        assignedBy: client.createdBy,
      });
    }
    return row.id;
  }

  /* ===================== xAPI packages: launch, credential, State API (0091) ===================== */

  /** The per-launch secret, derived (so a cmi5 fetch can hand it out once without storing it). */
  private launchSecret(id: number, registration: string): string {
    return createHmac('sha256', `${this.secretKey()}:launch`).update(`lx:${id}:${registration}`).digest('base64url');
  }

  private static sha(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  /** `Basic base64(lx<id>:<secret>)`, the Authorization value the content sends. */
  private launchAuth(id: number, registration: string): string {
    return Buffer.from(`lx${id}:${this.launchSecret(id, registration)}`).toString('base64');
  }

  /**
   * Launch an xAPI package for the signed-in learner (owner decision X1b).
   * Same access and journey gate as SCORM; a fresh registration and a
   * credential that can write for THIS learner and THIS package only, for
   * LAUNCH_HOURS. Returns the content URL with the launch parameters; the
   * player loads it in its frame.
   */
  async launch(
    scope: OrgScope,
    user: { userId: number; email: string; firstName?: string | null; lastName?: string | null },
    packageId: number,
    endpoint: string,
  ) {
    const lrs = this.normaliseEndpoint(endpoint);
    const pkg = await this.scorm.xapiLaunchTarget(scope, user.userId, packageId);
    const registration = randomUUID();
    const fetchToken = pkg.standard === 'cmi5' ? randomBytes(24).toString('base64url') : null;
    const expiresAt = new Date(Date.now() + LAUNCH_HOURS * 3600_000).toISOString();
    // The secret depends on the id, so the row is written with a placeholder
    // hash first and given its real hash straight after.
    const id = await this.repository.createLaunch(scope, {
      userId: user.userId,
      packageId,
      registration,
      secretHash: 'pending',
      fetchHash: fetchToken ? XapiService.sha(fetchToken) : null,
      expiresAt,
    });
    await this.repository.setLaunchSecretHash(id, XapiService.sha(this.launchSecret(id, registration)));
    void this.repository.deleteExpiredLaunches().catch(() => undefined);

    const activityId = pkg.activity_id ?? `urn:spectra:package:${pkg.id}`;
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
    const base = `/scorm/${pkg.package_dir}/`;
    let query: string;
    if (pkg.standard === 'cmi5') {
      const homePage = new URL(lrs).origin;
      const accountName = `u${user.userId}`;
      query = cmi5LaunchQuery({
        endpoint: lrs, auth: '', registration, activityId, email: user.email, name,
        fetchUrl: `${lrs}cmi5/fetch?l=${id}&t=${fetchToken}`, homePage, accountName,
      });
      const client = this.launchClient({ id, organization_id: scope.organizationId, user_id: user.userId, package_id: packageId, registration, activity_id: activityId, package_title: pkg.title });
      // cmi5 §10.2.1: the LMS writes LaunchData before the AU starts, then "launched".
      await this.repository.putState(scope, { userId: user.userId, packageId, activityId, registration, stateId: 'LMS.LaunchData' },
        JSON.stringify(cmi5LaunchData({ registration, returnUrl: '/my-courses', moveOn: pkg.cmi5_move_on, masteryScore: pkg.cmi5_mastery_score === null ? null : Number(pkg.cmi5_mastery_score) })),
        'application/json');
      await this.receiveFromLaunch(client, [parseStatement({
        actor: { objectType: 'Agent', account: { homePage, name: accountName } },
        verb: { id: CMI5_VERBS.launched, display: { 'en-US': 'launched' } },
        object: { id: activityId, objectType: 'Activity' },
        context: { registration, extensions: { 'https://w3id.org/xapi/cmi5/context/extensions/launchmode': 'Normal', 'https://w3id.org/xapi/cmi5/context/extensions/moveon': pkg.cmi5_move_on ?? 'NotApplicable' } },
        timestamp: new Date().toISOString(),
      }, null)]);
    } else {
      query = tincanLaunchQuery({ endpoint: lrs, auth: `Basic ${this.launchAuth(id, registration)}`, registration, activityId, email: user.email, name });
    }
    return { launch: { standard: pkg.standard, registration, url: withQuery(base + pkg.entry_point, query), expiresAt } };
  }

  /** The LRS base the content calls: an absolute http(s) URL ending in /xapi/. */
  private normaliseEndpoint(endpoint: string): string {
    let u: URL;
    try {
      u = new URL(endpoint);
    } catch {
      throw new BadRequestException('endpoint must be the absolute URL of this LRS.');
    }
    if (!/^https?:$/.test(u.protocol) || !/\/api\/xapi\/?$/.test(u.pathname)) {
      throw new BadRequestException('endpoint must end in /api/xapi/.');
    }
    u.pathname = u.pathname.replace(/\/?$/, '/');
    u.search = '';
    u.hash = '';
    return u.toString();
  }

  private launchClient(row: { id: number; organization_id: number; user_id: number; package_id: number; registration: string; activity_id: string | null; package_title: string }): XapiClient {
    return {
      connectionId: null,
      name: row.package_title,
      scope: createOrgScope(row.organization_id, this.organizations.getPlatformOrganizationId()),
      defaultHours: null,
      createdBy: null,
      launch: { id: row.id, userId: row.user_id, packageId: row.package_id, registration: row.registration, activityId: row.activity_id },
    };
  }

  /** HTTP Basic `lx<id>:<secret>` from launched content. Expired, unknown or wrong: 401. */
  async authenticateLaunch(username: string, secret: string): Promise<XapiClient> {
    const id = Number(username.slice(2));
    const row = Number.isInteger(id) && id > 0 ? await this.repository.findLaunch(id) : null;
    const ok =
      row !== null &&
      new Date(row.expires_at).getTime() > Date.now() &&
      secret.length > 0 &&
      XapiService.sha(secret).length === row.secret_hash.length &&
      timingSafeEqual(Buffer.from(XapiService.sha(secret)), Buffer.from(row.secret_hash));
    if (!ok || !row) throw new UnauthorizedException('This launch has expired or its credentials are wrong. Relaunch the lesson.');
    return this.launchClient(row);
  }

  /**
   * cmi5 fetch (cmi5 §8.2): the AU POSTs the one-time fetch URL and receives
   * the auth token for its launch. A second call is refused, as the spec asks.
   */
  async cmi5Fetch(launchId: number, token: string) {
    const row = Number.isInteger(launchId) ? await this.repository.findLaunch(launchId) : null;
    const valid =
      row !== null && row.standard === 'cmi5' && row.fetch_hash !== null && !!token &&
      row.fetch_hash === XapiService.sha(token) && new Date(row.expires_at).getTime() > Date.now();
    if (!valid || !row) return { 'error-code': '3', 'error-text': 'Unknown or expired fetch URL.' };
    if (!(await this.repository.useFetch(row.id))) {
      return { 'error-code': '1', 'error-text': 'This fetch URL has already been used.' };
    }
    return { 'auth-token': this.launchAuth(row.id, row.registration) };
  }

  /**
   * Statements from a launched package. The launch, not the statement's actor,
   * decides whose record it is (an actor that disagrees is ignored). Each one is
   * stored like any other (index row, raw JSON to R2) and scored by the SAME
   * path a SCORM commit takes (ScormService.saveTracking): lesson progress,
   * hours, points, certificates (owner decision X2).
   */
  private async receiveFromLaunch(client: XapiClient, parsed: ParsedStatement[]): Promise<string[]> {
    const launch = client.launch!;
    // Access and the journey gate are re-checked per request, like every SCORM write.
    await this.scorm.xapiLaunchTarget(client.scope, launch.userId, launch.packageId);
    const ids: string[] = [];
    const now = new Date();
    for (const p of parsed) {
      const r2Key = statementKey(client.scope.organizationId, p.statementId, now);
      const stored = await this.repository.insertStatement(client.scope, {
        connectionId: null,
        launchId: launch.id,
        packageId: launch.packageId,
        statementId: p.statementId,
        verbId: p.verbId,
        activityId: p.activityId,
        activityName: p.activityName,
        actorEmail: p.actorEmail,
        r2Key,
        raw: p.raw,
      });
      if (stored.created) {
        await this.repository.setOutcome(client.scope, stored.id, { outcome: 'matched', userId: launch.userId, externalCompletionId: null });
        const prev = await this.scorm.currentTracking(client.scope, launch.userId, launch.packageId);
        const cmi = statementToCmi(
          resultOf(p.raw, p.verbId, p.score, p.passed),
          prev ? { completion: prev.completion_status, success: prev.success_status } : null,
          launch.registration,
        );
        if (cmi) await this.scorm.saveTracking(client.scope, launch.userId, launch.packageId, { cmi_data: cmi as unknown as Record<string, unknown> });
        await this.storeRaw(stored.id, r2Key, p.raw);
      }
      ids.push(p.statementId);
    }
    void this.flushPending();
    return ids;
  }

  /** The State API key for a launched package's request; other callers are refused. */
  private stateKey(client: XapiClient, q: { activityId?: string; stateId?: string; registration?: string }) {
    if (!client.launch) throw new ForbiddenException('The State API is for launched packages only.');
    if (!q.activityId || !q.stateId) throw new BadRequestException('activityId and stateId are required.');
    return {
      userId: client.launch.userId,
      packageId: client.launch.packageId,
      activityId: q.activityId,
      registration: q.registration ?? '',
      stateId: q.stateId,
    };
  }

  async getState(client: XapiClient, q: { activityId?: string; stateId?: string; registration?: string }) {
    const row = await this.repository.getState(client.scope, this.stateKey(client, q));
    if (!row) throw new NotFoundException('No state document.');
    return row;
  }

  async putState(client: XapiClient, q: { activityId?: string; stateId?: string; registration?: string }, body: unknown, contentType: string | undefined, merge: boolean) {
    const key = this.stateKey(client, q);
    const isJson = (contentType ?? '').includes('json');
    let content = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    if (merge && isJson) {
      // xAPI §2.2.4: POST merges JSON objects into what is stored.
      const existing = await this.repository.getState(client.scope, key);
      if (existing && existing.content_type.includes('json')) {
        try {
          const a = JSON.parse(existing.content) as Record<string, unknown>;
          const b = (typeof body === 'string' ? JSON.parse(body) : body) as Record<string, unknown>;
          if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
            content = JSON.stringify({ ...a, ...b });
          }
        } catch {
          throw new BadRequestException('POST to the State API merges JSON objects only.');
        }
      }
    }
    if (content.length > 1_000_000) throw new BadRequestException('State documents are limited to 1 MB.');
    await this.repository.putState(client.scope, key, content, isJson ? 'application/json' : contentType || 'text/plain');
  }

  async deleteState(client: XapiClient, q: { activityId?: string; stateId?: string; registration?: string }) {
    await this.repository.deleteState(client.scope, this.stateKey(client, q));
  }

  /* ===================== admin ===================== */

  async listConnections(scope: OrgScope) {
    const rows = await this.repository.listConnections(scope);
    return {
      connections: rows.map((r) => ({
        id: r.id,
        name: r.name,
        clientId: r.client_id,
        defaultHours: r.default_hours === null ? null : Number(r.default_hours),
        createdBy: r.created_by_name,
        createdAt: r.created_at,
        revokedAt: r.revoked_at,
        lastUsedAt: r.last_used_at,
        statements: r.statements,
      })),
    };
  }

  /** Create a connection. The secret is returned ONCE and only its hash is kept. */
  async createConnection(scope: OrgScope, admin: AuthenticatedUser, input: { name: string; default_hours?: number | null }) {
    const name = input.name.trim();
    if (!name) throw new UnprocessableEntityException('Give the connection a name, such as LinkedIn Learning.');
    const clientId = `xapi_${randomBytes(12).toString('hex')}`;
    const secret = randomBytes(30).toString('base64url');
    const id = await this.repository.createConnection(scope, {
      name,
      clientId,
      secretHash: await hashPassword(secret),
      defaultHours: input.default_hours ?? null,
      createdBy: admin.userId,
    });
    void this.activity.record(scope, {
      type: 'xapi_connection_created',
      detail: `Created the xAPI connection "${name}"`,
      actor: admin,
      subjectType: 'xapi_connection',
      subjectId: id,
    });
    return { connection: { id, name, clientId, secret, defaultHours: input.default_hours ?? null } };
  }

  async revokeConnection(scope: OrgScope, admin: AuthenticatedUser, id: number) {
    const row = await this.repository.findConnection(scope, id);
    if (!row) throw new NotFoundException('Connection not found');
    if (row.revoked_at) throw new ConflictException('This connection is already revoked.');
    await this.repository.revokeConnection(scope, id);
    void this.activity.record(scope, {
      type: 'xapi_connection_revoked',
      detail: `Revoked the xAPI connection "${row.name}"`,
      actor: admin,
      subjectType: 'xapi_connection',
      subjectId: id,
    });
    return { ok: true };
  }

  async listStatements(scope: OrgScope, q: { outcome?: string; connection_id?: number; limit?: number; offset?: number }) {
    if (q.outcome && !(XAPI_OUTCOMES as readonly string[]).includes(q.outcome)) {
      throw new BadRequestException(`outcome must be one of: ${XAPI_OUTCOMES.join(', ')}`);
    }
    const limit = Math.min(200, Math.max(1, q.limit ?? 50));
    const offset = Math.max(0, q.offset ?? 0);
    const { rows, total } = await this.repository.listStatements(scope, {
      outcome: q.outcome,
      connectionId: q.connection_id,
      limit,
      offset,
    });
    return {
      total,
      statements: rows.map((r) => ({
        id: r.id,
        statementId: r.statement_id,
        connectionId: r.connection_id,
        connection: r.connection_name,
        verb: r.verb_id.split('/').pop() ?? r.verb_id,
        verbId: r.verb_id,
        activityId: r.activity_id,
        activityName: r.activity_name,
        actorEmail: r.actor_email,
        receivedAt: r.received_at,
        outcome: r.outcome,
        learner: r.learner_name,
        completed: r.external_completion_id !== null,
      })),
    };
  }

  /** Match an unmatched statement to a person, and act on it as if it had matched on arrival. */
  async matchStatement(scope: OrgScope, admin: AuthenticatedUser, id: number, userId: number) {
    const row = await this.repository.findStatement(scope, id);
    if (!row) throw new NotFoundException('Statement not found');
    if (row.outcome !== 'unmatched') {
      throw new UnprocessableEntityException('Only an unmatched statement can be matched.');
    }
    const person = await this.repository.findActiveUser(scope, userId);
    if (!person) throw new NotFoundException('That person is not an active member of your organisation.');
    const client: XapiClient = {
      connectionId: row.connection_id,
      name: row.connection_name,
      scope,
      defaultHours: row.default_hours === null ? null : Number(row.default_hours),
      createdBy: row.created_by,
    };
    const parsed = parseStatement(await this.rawOf(row));
    await this.act(client, row.id, parsed, person.id);
    void this.activity.record(scope, {
      type: 'xapi_statement_matched',
      detail: `Matched an xAPI statement from "${row.connection_name}" to a learner`,
      actor: admin,
      subjectType: 'xapi_statement',
      subjectId: row.id,
    });
    return { ok: true };
  }

  /** One statement for the admin's detail view: the index row plus the raw JSON from R2. */
  async getStatement(scope: OrgScope, id: number) {
    const row = await this.repository.findStatement(scope, id);
    if (!row) throw new NotFoundException('Statement not found');
    return {
      statement: {
        id: row.id,
        statementId: row.statement_id,
        connection: row.connection_name,
        verbId: row.verb_id,
        activityId: row.activity_id,
        activityName: row.activity_name,
        actorEmail: row.actor_email,
        receivedAt: row.received_at,
        outcome: row.outcome,
        storedInR2: row.raw_pending === null,
        raw: await this.rawOf(row),
      },
    };
  }

  async discardStatement(scope: OrgScope, admin: AuthenticatedUser, id: number) {
    const row = await this.repository.findStatement(scope, id);
    if (!row) throw new NotFoundException('Statement not found');
    if (row.outcome !== 'unmatched') {
      throw new UnprocessableEntityException('Only an unmatched statement can be discarded.');
    }
    await this.repository.setOutcome(scope, id, { outcome: 'discarded', userId: null, externalCompletionId: null });
    void this.activity.record(scope, {
      type: 'xapi_statement_discarded',
      detail: `Discarded an unmatched xAPI statement from "${row.connection_name}"`,
      actor: admin,
      subjectType: 'xapi_statement',
      subjectId: row.id,
    });
    return { ok: true };
  }

  /* ===================== learner ===================== */

  async listForLearner(scope: OrgScope, userId: number) {
    const rows = await this.repository.listForLearner(scope, userId);
    return {
      completions: rows.map((r) => ({
        id: r.id,
        title: r.title,
        provider: r.provider_name,
        completedAt: r.completed_at,
        hours: Number(r.hours),
        score: r.score === null ? null : Number(r.score),
        passed: r.passed,
        /** 'xapi' (sent by a connection) or 'import' (learning history import, 0132). */
        source: r.source,
        certificate_number: r.certificate_number,
        certificate_expiry: r.certificate_expiry,
      })),
    };
  }
}
