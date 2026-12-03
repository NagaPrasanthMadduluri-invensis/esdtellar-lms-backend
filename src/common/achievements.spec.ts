import { milestonesReached, milestoneText, streakFromDays } from './achievements';

describe('achievement milestones (2026-12-03)', () => {
  it('points: every rung reached, none below the first', () => {
    expect(milestonesReached('points', 99)).toEqual([]);
    expect(milestonesReached('points', 100)).toEqual([100]);
    expect(milestonesReached('points', 830)).toEqual([100, 250, 500]);
    expect(milestonesReached('points', null)).toEqual([]);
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

  it('says each milestone in words', () => {
    expect(milestoneText('points', 1000).title).toBe('1,000 points reached');
    expect(milestoneText('streak', 7).title).toBe('7-day learning streak');
    expect(milestoneText('rank', 1).title).toBe('You are #1 on the leaderboard');
    expect(milestoneText('rank', 10).title).toBe('You reached the top 10');
  });
});
