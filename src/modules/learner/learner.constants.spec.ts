import { relativeTime } from './learner.constants';

describe('relativeTime (Home recent activity)', () => {
  beforeAll(() => {
    jest.useFakeTimers();
    // 1 Dec 2026, early evening on the server's clock.
    jest.setSystemTime(new Date(2026, 11, 1, 18, 30));
  });
  afterAll(() => jest.useRealTimers());

  it('calls something done earlier today "Today", never "-1 days ago"', () => {
    expect(relativeTime(new Date(2026, 11, 1, 9, 5).toISOString())).toBe('Today');
    expect(relativeTime('2026-12-01 11:00:00+00')).toBe('Today');
  });

  it('counts calendar days, not 24-hour blocks', () => {
    expect(relativeTime(new Date(2026, 10, 30, 23, 50).toISOString())).toBe('Yesterday');
    expect(relativeTime(new Date(2026, 10, 28, 8, 0).toISOString())).toBe('3 days ago');
    expect(relativeTime(new Date(2026, 10, 17, 8, 0).toISOString())).toBe('2 weeks ago');
  });

  it('reads a future-dated row as Today and an empty or bad value as nothing', () => {
    expect(relativeTime(new Date(2026, 11, 2, 1, 0).toISOString())).toBe('Today');
    expect(relativeTime(null)).toBe('');
    expect(relativeTime('not a date')).toBe('');
  });
});

describe('finishedEarly / earlyBonusBy (owner 2026-12-08: the stored L&D date)', () => {
  const { finishedEarly, earlyBonusBy } = require('./learner.constants');
  it('before the cutover keeps the old assigned + 44 days window, so earned points never move', () => {
    expect(finishedEarly('2026-12-01', '2026-11-01 10:00:00+00', null)).toBe(true);
    expect(finishedEarly('2026-12-01', '2026-09-01 10:00:00+00', '2026-12-30')).toBe(false);
  });
  it('from the cutover: on or before the stored due date; none stored, no bonus', () => {
    expect(finishedEarly('2026-12-10', '2026-12-01 10:00:00+00', '2026-12-10')).toBe(true);
    expect(finishedEarly('2026-12-11', '2026-12-01 10:00:00+00', '2026-12-10')).toBe(false);
    expect(finishedEarly('2026-12-10', '2026-12-01 10:00:00+00', null)).toBe(false);
  });
  it('the bonus day is the stored date or nothing', () => {
    expect(earlyBonusBy('2027-01-21')).toBe('2027-01-21');
    expect(earlyBonusBy(null)).toBeNull();
    expect(earlyBonusBy('')).toBeNull();
  });
});
