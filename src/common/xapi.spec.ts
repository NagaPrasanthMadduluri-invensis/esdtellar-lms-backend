import {
  durationToHours,
  hoursFor,
  isSupportedVersion,
  outcomeFor,
  parseStatement,
  StatementError,
  XAPI_VERBS,
} from './xapi';

const base = (over: Record<string, unknown> = {}) => ({
  actor: { mbox: 'mailto:Aarav.Mehta@Demo.Example' },
  verb: { id: XAPI_VERBS.completed },
  object: { id: 'https://www.linkedin.com/learning/excel-essentials', definition: { name: { 'en-US': 'Excel Essentials' } } },
  ...over,
});

describe('xAPI statement parsing (0090)', () => {
  it('reads actor email (lowercased), verb, activity and name', () => {
    const p = parseStatement(base());
    expect(p.actorEmail).toBe('aarav.mehta@demo.example');
    expect(p.verbId).toBe(XAPI_VERBS.completed);
    expect(p.activityId).toBe('https://www.linkedin.com/learning/excel-essentials');
    expect(p.activityName).toBe('Excel Essentials');
    expect(p.statementId).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.raw.id).toBe(p.statementId);
  });

  it('accepts an account whose name is an email, and none otherwise', () => {
    expect(parseStatement(base({ actor: { account: { homePage: 'https://x', name: 'Divya@x.com' } } })).actorEmail).toBe('divya@x.com');
    expect(parseStatement(base({ actor: { account: { homePage: 'https://x', name: '1234' } } })).actorEmail).toBeNull();
    expect(parseStatement(base({ actor: { mbox_sha1sum: 'abc' } })).actorEmail).toBeNull();
  });

  it('refuses a statement without actor identity, verb.id or object.id', () => {
    expect(() => parseStatement(base({ actor: {} }))).toThrow(StatementError);
    expect(() => parseStatement(base({ verb: {} }))).toThrow('verb.id is required.');
    expect(() => parseStatement(base({ object: {} }))).toThrow('object.id is required.');
    expect(() => parseStatement([])).toThrow(StatementError);
  });

  it('keeps a given id, uses the PUT id, and refuses a mismatch or a non-UUID', () => {
    const id = '3d4ff3a1-6b8e-4a0b-9c2e-1f2a3b4c5d6e';
    expect(parseStatement(base({ id })).statementId).toBe(id);
    expect(parseStatement(base(), id).statementId).toBe(id);
    expect(() => parseStatement(base({ id }), '00000000-0000-4000-8000-000000000000')).toThrow('does not match');
    expect(() => parseStatement(base({ id: 'nope' }))).toThrow('id must be a UUID.');
  });

  it('reads score from scaled or raw/max, and passed from success or the verb', () => {
    expect(parseStatement(base({ result: { score: { scaled: 0.92 } } })).score).toBe(92);
    expect(parseStatement(base({ result: { score: { raw: 18, max: 20 } } })).score).toBe(90);
    expect(parseStatement(base({ verb: { id: XAPI_VERBS.passed } })).passed).toBe(true);
    expect(parseStatement(base({ verb: { id: XAPI_VERBS.failed } })).passed).toBe(false);
    expect(parseStatement(base({ result: { success: false } })).passed).toBe(false);
    expect(parseStatement(base()).passed).toBeNull();
  });

  it('uses the statement timestamp when valid', () => {
    expect(parseStatement(base({ timestamp: '2026-11-20T10:00:00Z' })).occurredAt).toBe('2026-11-20T10:00:00.000Z');
  });
});

describe('xAPI durations, outcomes and hours', () => {
  it('converts ISO 8601 durations to hours', () => {
    expect(durationToHours('PT1H30M')).toBe(1.5);
    expect(durationToHours('PT45M')).toBe(0.75);
    expect(durationToHours('P1DT2H')).toBe(26);
    expect(durationToHours('PT3600S')).toBe(1);
    expect(durationToHours('P1Y')).toBeNull();
    expect(durationToHours('PT')).toBeNull();
    expect(durationToHours(90)).toBeNull();
  });

  it('acts only on the four verbs, and needs a learner to match', () => {
    expect(outcomeFor(XAPI_VERBS.completed, true)).toBe('matched');
    expect(outcomeFor(XAPI_VERBS.progressed, false)).toBe('unmatched');
    expect(outcomeFor('http://adlnet.gov/expapi/verbs/experienced', true)).toBe('ignored');
  });

  it('takes hours from the duration, then the connection default, then 0', () => {
    expect(hoursFor(1.25, 2)).toBe(1.25);
    expect(hoursFor(null, 2)).toBe(2);
    expect(hoursFor(null, null)).toBe(0);
    expect(hoursFor(5000, null)).toBe(999);
  });

  it('accepts only 1.0.x version headers', () => {
    expect(isSupportedVersion('1.0.3')).toBe(true);
    expect(isSupportedVersion('1.0')).toBe(true);
    expect(isSupportedVersion('2.0.0')).toBe(false);
    expect(isSupportedVersion(undefined)).toBe(false);
  });
});
