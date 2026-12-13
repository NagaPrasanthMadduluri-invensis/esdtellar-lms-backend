import { learnedToday, learningDay, milestonesReached, milestoneText, STREAK_LOOKBACK_DAYS, STREAK_MILESTONES, streakFromDays } from './achievements';

describe('achievement milestones (2026-12-03)', () => {
  it('points: every rung reached, none below the first', () => {
    expect(milestonesReached('points', 99)).toEqual([]);
    expect(milestonesReached('points', 100)).toEqual([100]);
    expect(milestonesReached('points', 830)).toEqual([100, 250, 500]);
    expect(milestonesReached('points', null)).toEqual([]);
  });

  it('looks back far enough that every streak milestone can be reached (100 days was unreachable at 60)', () => {
    expect(STREAK_LOOKBACK_DAYS).toBeGreaterThan(STREAK_MILESTONES.at(-1)!);
    const today = new Date(2026, 11, 13, 12);
    const days = Array.from({ length: 101 }, (_, i) => {
      const d = new Date(2026, 11, 13 - i);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    });
    expect(streakFromDays(days, today)).toBe(101);
    expect(milestonesReached('streak', 101)).toContain(100);
  });

  it('streak: 3, 7, 14, 30, 60, 100 days', () => {
    expect(milestonesReached('streak', 2)).toEqual([]);
    expect(milestonesReached('streak', 7)).toEqual([3, 7]);
  });

  it('rank: every tier the rank sits inside; no rank is no tier', () => {
    expect(milestonesReached('rank', 11)).toEqual([]);
    expect(milestonesReached('rank', 7)).toEqual([10]);
    expect(milestonesReached('rank', 1)).toEqual([10, 3, 1]);
    expect(milestonesReached('rank', 0)).toEqual([]);
  });

  it('a streak ends today or yesterday and breaks on a missed day', () => {
    const today = new Date('2026-12-03T10:00:00Z');
    expect(streakFromDays(['2026-12-03', '2026-12-02', '2026-12-01'], today)).toBe(3);
    // Not studied yet today: yesterday's run still counts.
    expect(streakFromDays(['2026-12-02', '2026-12-01'], today)).toBe(2);
    expect(streakFromDays(['2026-12-03', '2026-12-01'], today)).toBe(1);
    expect(streakFromDays([], today)).toBe(0);
  });

  it('counts learning days in India time (owner, 2026-12-08)', () => {
    // 20:00 UTC on 2 Dec is 01:30 IST on 3 Dec: already "today" = 3 Dec.
    const lateUtc = new Date('2026-12-02T20:00:00Z');
    expect(learningDay(lateUtc)).toBe('2026-12-03');
    expect(learningDay(new Date('2026-12-02T18:29:00Z'))).toBe('2026-12-02');
    expect(streakFromDays(['2026-12-03', '2026-12-02'], lateUtc)).toBe(2);
    // Across a month end.
    expect(streakFromDays(['2026-12-01', '2026-11-30', '2026-11-29'], new Date('2026-12-01T05:00:00Z'))).toBe(3);
  });

  it('knows whether today already has activity', () => {
    const today = new Date('2026-12-03T10:00:00Z');
    expect(learnedToday(['2026-12-03', '2026-12-02'], today)).toBe(true);
    expect(learnedToday(['2026-12-02'], today)).toBe(false);
    expect(learnedToday([], today)).toBe(false);
  });

  it('says each milestone in words', () => {
    expect(milestoneText('points', 1000).title).toBe('1,000 points reached');
    expect(milestoneText('streak', 7).title).toBe('7-day learning streak');
    expect(milestoneText('rank', 1).title).toBe('You are #1 on the leaderboard');
    expect(milestoneText('rank', 10).title).toBe('You reached the top 10');
  });
});
