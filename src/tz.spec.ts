import { indiaDayOf, indiaMonthOf, localDay, toIsoInstant } from './tz';

describe('indiaDayOf / indiaMonthOf', () => {
  const cases: [string | Date | null | undefined, string | null][] = [
    ['2026-12-09T18:29:59.999Z', '2026-12-09'],
    ['2026-12-09T18:30:00Z', '2026-12-10'],
    ['2026-12-09 19:00:00+00', '2026-12-10'],
    ['2026-12-10 00:30:00+05:30', '2026-12-10'],
    ['2026-12-10', '2026-12-10'],
    [new Date('2026-12-09T19:00:00Z'), '2026-12-10'],
    [null, null],
    [undefined, null],
    ['', null],
    ['garbage', null],
  ];

  it.each(cases)('indiaDayOf(%p) = %p', (v, out) => expect(indiaDayOf(v)).toBe(out));

  it('gives the India month', () => {
    expect(indiaMonthOf('2026-11-30T19:00:00Z')).toBe('2026-12');
    expect(indiaMonthOf('2026-11-30T18:00:00Z')).toBe('2026-11');
    expect(indiaMonthOf(null)).toBeNull();
  });

  it('does not depend on the process zone', () => {
    const saved = process.env.TZ;
    try {
      process.env.TZ = 'UTC';
      expect(indiaDayOf('2026-12-09T19:00:00Z')).toBe('2026-12-10');
      process.env.TZ = 'America/Los_Angeles';
      expect(indiaDayOf('2026-12-09 19:00:00+00')).toBe('2026-12-10');
      expect(indiaDayOf('2026-12-10')).toBe('2026-12-10');
    } finally {
      process.env.TZ = saved;
    }
  });

  it('localDay is the India day (the process zone)', () => {
    expect(localDay(new Date('2026-12-09T19:00:00Z'))).toBe('2026-12-10');
  });

  it('toIsoInstant turns Postgres text into ISO', () => {
    expect(toIsoInstant('2026-12-09 10:00:00+05:30')).toBe('2026-12-09T04:30:00Z');
  });
});
