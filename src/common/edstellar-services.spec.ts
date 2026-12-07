import {
  isClosedStatus,
  REQUEST_STATUSES,
  toPrefixTsQuery,
} from './edstellar-services';

describe('toPrefixTsQuery', () => {
  it('turns words into prefix terms joined by AND', () => {
    expect(toPrefixTsQuery('lead man')).toBe('lead:* & man:*');
  });

  it('drops every tsquery operator and quote', () => {
    expect(toPrefixTsQuery("a&b|c!d(e)f")).toBe('a:* & b:* & c:* & d:* & e:*');
    expect(toPrefixTsQuery("x:*'y\\z")).toBe('x:* & y:* & z:*');
    expect(toPrefixTsQuery(":*&|!()'\\")).toBeNull();
  });

  it('caps at five tokens', () => {
    expect(toPrefixTsQuery('a b c d e f g')).toBe('a:* & b:* & c:* & d:* & e:*');
  });

  it('returns null for empty or missing input', () => {
    expect(toPrefixTsQuery('')).toBeNull();
    expect(toPrefixTsQuery('   ')).toBeNull();
    expect(toPrefixTsQuery(undefined)).toBeNull();
    expect(toPrefixTsQuery(null)).toBeNull();
  });

  it('keeps non-latin letters and digits', () => {
    expect(toPrefixTsQuery('Gestión 2026')).toBe('Gestión:* & 2026:*');
  });
});

describe('isClosedStatus', () => {
  it('is closed for completed, declined and the legacy closed', () => {
    expect(isClosedStatus('completed')).toBe(true);
    expect(isClosedStatus('declined')).toBe(true);
    expect(isClosedStatus('closed')).toBe(true);
  });

  it('is open for the other statuses', () => {
    for (const s of ['pending', 'in_discussion', 'proposal_sent']) {
      expect(isClosedStatus(s)).toBe(false);
    }
  });

  it('covers every status', () => {
    expect(REQUEST_STATUSES).toHaveLength(6);
  });
});
