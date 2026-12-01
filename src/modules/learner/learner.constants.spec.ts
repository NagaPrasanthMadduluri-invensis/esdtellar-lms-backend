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
