import {
  DEFAULT_YEARLY_HOURS_GOAL,
  isWeeklyGoalOption,
  monthlyGoalFromYearly,
  weekBounds,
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
});
