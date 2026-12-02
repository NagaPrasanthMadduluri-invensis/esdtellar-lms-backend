/**
 * xAPI receive (0090): the pure part. What a statement says, read once, with no
 * I/O, so the rules are unit-tested and the service only orchestrates.
 *
 * Spectra LMS acts on four ADL verbs and stores everything else as `ignored`:
 *   completed, passed  -> an External completion for a matched learner
 *   failed, progressed -> recorded against the matched learner, no completion
 * Spectra never creates an account from a statement (owner decision X3): an
 * email that is not an active person in the organisation is `unmatched` and
 * waits for an Admin.
 */
import { randomUUID } from 'node:crypto';

export const XAPI_VERBS = {
  completed: 'http://adlnet.gov/expapi/verbs/completed',
  passed: 'http://adlnet.gov/expapi/verbs/passed',
  failed: 'http://adlnet.gov/expapi/verbs/failed',
  progressed: 'http://adlnet.gov/expapi/verbs/progressed',
} as const;

/** Verbs that give a completion. */
export const COMPLETING_VERBS: readonly string[] = [XAPI_VERBS.completed, XAPI_VERBS.passed];
/** Verbs Spectra acts on at all (matched or unmatched); every other verb is `ignored`. */
export const ACTIONABLE_VERBS: readonly string[] = Object.values(XAPI_VERBS);

export const XAPI_OUTCOMES = ['matched', 'unmatched', 'ignored', 'discarded'] as const;
export type XapiOutcome = (typeof XAPI_OUTCOMES)[number];

/** The xAPI version this LRS answers with (`GET /about` and response headers). */
export const XAPI_VERSION = '1.0.3';

/** `X-Experience-API-Version` must be 1.0.x (xAPI 1.0.3 §6.2). */
export function isSupportedVersion(header: string | undefined | null): boolean {
  return typeof header === 'string' && /^1\.0(\.\d+)?$/.test(header.trim());
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ParsedStatement {
  statementId: string;
  verbId: string;
  activityId: string;
  activityName: string | null;
  /** Lowercased, from `mbox` (mailto:) or an `account.name` that is an email. Null when neither. */
  actorEmail: string | null;
  /** ISO timestamp: the statement's own `timestamp`, else now. */
  occurredAt: string;
  /** From `result.duration`, in hours; null when absent or unreadable. */
  durationHours: number | null;
  /** 0 to 100, from `result.score.scaled` or raw/max; null when absent. */
  score: number | null;
  /** `result.success`, else true for `passed` and false for `failed`. */
  passed: boolean | null;
  /** The statement exactly as received (with the id Spectra assigned, if it had none). */
  raw: Record<string, unknown>;
}

export class StatementError extends Error {}

/**
 * ISO 8601 duration (xAPI `result.duration`, e.g. `PT1H30M`, `P1DT2H`, `PT45.5S`)
 * to hours. Years and months are refused (their length is ambiguous); null on
 * anything unreadable rather than a guess.
 */
export function durationToHours(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^P(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
    value.trim(),
  );
  if (!m || value.trim() === 'P' || value.trim() === 'PT') return null;
  const [, w, d, h, min, s] = m.map((x) => (x === undefined ? 0 : Number(x))) as number[];
  const hours = w * 168 + d * 24 + h + min / 60 + s / 3600;
  return Number.isFinite(hours) ? Math.round(hours * 100) / 100 : null;
}

function emailOf(actor: unknown): string | null {
  if (!actor || typeof actor !== 'object') return null;
  const a = actor as Record<string, unknown>;
  if (typeof a.mbox === 'string' && a.mbox.toLowerCase().startsWith('mailto:')) {
    const e = a.mbox.slice(7).trim().toLowerCase();
    return e.includes('@') ? e : null;
  }
  const account = a.account as Record<string, unknown> | undefined;
  if (account && typeof account.name === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(account.name.trim())) {
    return account.name.trim().toLowerCase();
  }
  return null;
}

function hasActorIdentity(actor: unknown): boolean {
  if (!actor || typeof actor !== 'object') return false;
  const a = actor as Record<string, unknown>;
  const account = a.account as Record<string, unknown> | undefined;
  return (
    typeof a.mbox === 'string' ||
    typeof a.mbox_sha1sum === 'string' ||
    typeof a.openid === 'string' ||
    (!!account && typeof account.name === 'string' && typeof account.homePage === 'string')
  );
}

function nameOf(definition: unknown): string | null {
  if (!definition || typeof definition !== 'object') return null;
  const name = (definition as Record<string, unknown>).name;
  if (!name || typeof name !== 'object') return null;
  const map = name as Record<string, unknown>;
  const pick = map['en-US'] ?? map['en-GB'] ?? map.en ?? Object.values(map)[0];
  return typeof pick === 'string' && pick.trim() ? pick.trim().slice(0, 300) : null;
}

function scoreOf(result: Record<string, unknown> | undefined): number | null {
  const score = result?.score as Record<string, unknown> | undefined;
  if (!score) return null;
  if (typeof score.scaled === 'number' && score.scaled >= -1 && score.scaled <= 1) {
    return Math.round(Math.max(0, score.scaled) * 10000) / 100;
  }
  if (typeof score.raw === 'number' && typeof score.max === 'number' && score.max > 0) {
    const min = typeof score.min === 'number' ? score.min : 0;
    return Math.round(((score.raw - min) / (score.max - min)) * 10000) / 100;
  }
  return null;
}

/**
 * Validate the minimum xAPI shape (actor identity, verb.id, object.id) and read
 * what Spectra needs. Throws StatementError with a sentence a sender can act on.
 */
export function parseStatement(input: unknown, idFromQuery?: string | null): ParsedStatement {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new StatementError('A statement must be a JSON object.');
  }
  const raw = { ...(input as Record<string, unknown>) };

  let statementId = typeof raw.id === 'string' ? raw.id : null;
  if (idFromQuery) {
    if (!UUID.test(idFromQuery)) throw new StatementError('statementId must be a UUID.');
    if (statementId && statementId.toLowerCase() !== idFromQuery.toLowerCase()) {
      throw new StatementError('The statement id does not match the statementId parameter.');
    }
    statementId = idFromQuery;
  }
  if (statementId && !UUID.test(statementId)) throw new StatementError('id must be a UUID.');
  statementId = (statementId ?? randomUUID()).toLowerCase();
  raw.id = statementId;

  if (!hasActorIdentity(raw.actor)) {
    throw new StatementError('actor must identify a person (mbox, mbox_sha1sum, openid or account).');
  }
  const verb = raw.verb as Record<string, unknown> | undefined;
  if (!verb || typeof verb.id !== 'string' || !verb.id.trim()) {
    throw new StatementError('verb.id is required.');
  }
  const object = raw.object as Record<string, unknown> | undefined;
  if (!object || typeof object.id !== 'string' || !object.id.trim()) {
    throw new StatementError('object.id is required.');
  }

  const result = (raw.result && typeof raw.result === 'object' ? raw.result : undefined) as
    | Record<string, unknown>
    | undefined;
  const verbId = verb.id.trim();
  let passed: boolean | null = typeof result?.success === 'boolean' ? result.success : null;
  if (passed === null && verbId === XAPI_VERBS.passed) passed = true;
  if (passed === null && verbId === XAPI_VERBS.failed) passed = false;

  const ts = typeof raw.timestamp === 'string' && !Number.isNaN(Date.parse(raw.timestamp))
    ? new Date(raw.timestamp).toISOString()
    : new Date().toISOString();

  return {
    statementId,
    verbId,
    activityId: object.id.trim().slice(0, 2000),
    activityName: nameOf(object.definition),
    actorEmail: emailOf(raw.actor),
    occurredAt: ts,
    durationHours: durationToHours(result?.duration),
    score: scoreOf(result),
    passed,
    raw,
  };
}

/** What Spectra does with a parsed statement, given whether its learner was found. */
export function outcomeFor(verbId: string, learnerFound: boolean): XapiOutcome {
  if (!ACTIONABLE_VERBS.includes(verbId)) return 'ignored';
  return learnerFound ? 'matched' : 'unmatched';
}

/** Hours to record: the statement's duration, else the connection's default, else 0. Capped at 999. */
export function hoursFor(durationHours: number | null, defaultHours: number | null): number {
  const h = durationHours ?? defaultHours ?? 0;
  return Math.min(999, Math.max(0, Math.round(h * 100) / 100));
}
