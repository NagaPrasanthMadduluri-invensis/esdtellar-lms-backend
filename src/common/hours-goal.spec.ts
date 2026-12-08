import {
  DEFAULT_YEARLY_HOURS_GOAL,
  isAllowedWeeklyGoal,
  isWeeklyGoalOption,
  monthlyGoalFromYearly,
  orgWeeklyPaceMinutes,
  weekBounds,
  yearGoalProgress,
  yearlyGoal,
} from './hours-goal';

describe('hours-goal', () => {
  it('falls back to 120 h a year when unset or invalid', () => {
    expect(DEFAULT_YEARLY_HOURS_GOAL).toBe(120);
    expect(yearlyGoal(null)).toBe(120);
    expect(yearlyGoal(undefined)).toBe(120);
    expect(yearlyGoal(0)).toBe(120);
    expect(yearlyGoal(300)).toBe(300);
  });

  it('derives the monthly goal as yearly / 12, one decimal', () => {
    expect(monthlyGoalFromYearly(null)).toBe(10);
    expect(monthlyGoalFromYearly(240)).toBe(20);
    expect(monthlyGoalFromYearly(100)).toBe(8.3);
  });

  it('accepts only the four weekly choices', () => {
    for (const m of [30, 60, 120, 180]) expect(isWeeklyGoalOption(m)).toBe(true);
    for (const m of [0, 45, 240, null]) expect(isWeeklyGoalOption(m)).toBe(false);
  });

  it('weeks run Monday to Sunday', () => {
    // Wednesday 9 Dec 2026 -> Monday 7 Dec to Monday 14 Dec.
    expect(weekBounds(new Date(2026, 11, 9))).toEqual({ start: '2026-12-07', end: '2026-12-14' });
    // Sunday 13 Dec is still in that week.
    expect(weekBounds(new Date(2026, 11, 13))).toEqual({ start: '2026-12-07', end: '2026-12-14' });
    // Monday 7 Dec starts it.
    expect(weekBounds(new Date(2026, 11, 7)).start).toBe('2026-12-07');
    // Across a year end.
    expect(weekBounds(new Date(2027, 0, 1))).toEqual({ start: '2026-12-28', end: '2027-01-04' });
  });

  it('matches the organisation pace: 30 h a year is 35 min a week; unset is null', () => {
    expect(orgWeeklyPaceMinutes(30)).toBe(35);
    expect(orgWeeklyPaceMinutes(120)).toBe(140);
    expect(orgWeeklyPaceMinutes(1)).toBe(5);
    expect(orgWeeklyPaceMinutes(null)).toBeNull();
    expect(isAllowedWeeklyGoal(35, 35)).toBe(true);
    expect(isAllowedWeeklyGoal(35, null)).toBe(false);
    expect(isAllowedWeeklyGoal(60, null)).toBe(true);
  });

  it('places this year against an even pace', () => {
    const jul1 = new Date(2026, 6, 1); // day 182 of 365: even pace for 30 h is about 15 h
    expect(yearGoalProgress(30, 15, jul1).status).toBe('on_track');
    expect(yearGoalProgress(30, 18, jul1)).toMatchObject({ status: 'ahead', diff_hours: 3 });
    const behind = yearGoalProgress(30, 10, jul1);
    expect(behind.status).toBe('behind');
    expect(behind.catch_up_minutes_per_week).toBe(50); // 20 h over 26.3 weeks = 45.6 min, rounded up to 5
    expect(yearGoalProgress(30, 31, jul1).status).toBe('reached');
    expect(yearGoalProgress(30, 0, jul1).projected_date).toBeNull();
    expect(yearGoalProgress(30, 15, jul1).projected_date).toBe('2026-12-30');
  });
});
