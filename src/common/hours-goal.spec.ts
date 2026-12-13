import {
  DEFAULT_YEARLY_HOURS_GOAL,
  effectiveWeeklyGoal,
  isAllowedWeeklyGoal,
  isWeeklyGoalOption,
  monthlyGoalFromYearly,
  orgWeeklyPaceMinutes,
  weekBounds,
  yearGoalProgress,
  yearlyGoal,
  weeklyGoalOptions,
  weeklyStreak,
  WORKING_WEEKS_PER_YEAR,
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

  it('sets the organisation pace over 46 working weeks, rounded up to 5: 30 h a year is 40 min a week; unset is null', () => {
    expect(WORKING_WEEKS_PER_YEAR).toBe(46);
    expect(orgWeeklyPaceMinutes(30)).toBe(40);
    expect(orgWeeklyPaceMinutes(120)).toBe(160);
    expect(orgWeeklyPaceMinutes(1)).toBe(5);
    expect(orgWeeklyPaceMinutes(null)).toBeNull();
  });

  it('never lets a learner choose below the organisation pace, and always offers a stretch (owner 2026-12-13)', () => {
    expect(weeklyGoalOptions(null)).toEqual([30, 60, 120, 180]);
    expect(weeklyGoalOptions(40)).toEqual([40, 60, 120, 180]);
    expect(weeklyGoalOptions(160)).toEqual([160, 180, 240]);
    expect(weeklyGoalOptions(240)[0]).toBe(240);
    expect(weeklyGoalOptions(240).length).toBeGreaterThanOrEqual(3);
    expect(weeklyGoalOptions(240).slice(1).every((v) => v > 240)).toBe(true);
    expect(isAllowedWeeklyGoal(40, 40)).toBe(true);
    expect(isAllowedWeeklyGoal(30, 40)).toBe(false);
    expect(isAllowedWeeklyGoal(35, null)).toBe(false);
    expect(isAllowedWeeklyGoal(60, null)).toBe(true);
  });

  it('applies the organisation pace when the learner chose less or nothing', () => {
    expect(effectiveWeeklyGoal(null, 40)).toBe(40);
    expect(effectiveWeeklyGoal(30, 40)).toBe(40);
    expect(effectiveWeeklyGoal(120, 40)).toBe(120);
    expect(effectiveWeeklyGoal(60, null)).toBe(60);
    expect(effectiveWeeklyGoal(null, null)).toBeNull();
  });

  describe('weekly streak', () => {
    const sun = new Date(2026, 11, 13); // Sunday; this week starts Mon 7 Dec
    const w = (entries: [string, number][]) => new Map(entries);

    it('counts weeks on target, the running week only once met', () => {
      const m = w([['2026-11-23', 60], ['2026-11-30', 45], ['2026-12-07', 10]]);
      expect(weeklyStreak(m, 40, sun)).toEqual({ weeks: 2, status: 'active', this_week_met: false, target_minutes: 40 });
      m.set('2026-12-07', 40);
      expect(weeklyStreak(m, 40, sun).weeks).toBe(3);
    });

    it('a weekend never breaks it: a week is the unit', () => {
      expect(weeklyStreak(w([['2026-12-07', 50]]), 40, sun).weeks).toBe(1);
    });

    it('one missed week pauses, two missed weeks end it', () => {
      // last full week (30 Nov) missed, the two before met
      const paused = weeklyStreak(w([['2026-11-16', 50], ['2026-11-23', 50], ['2026-11-30', 5]]), 40, sun);
      expect(paused).toMatchObject({ weeks: 2, status: 'paused' });
      // met again this week: the pause is over and the streak grows
      expect(weeklyStreak(w([['2026-11-16', 50], ['2026-11-23', 50], ['2026-12-07', 45]]), 40, sun)).toMatchObject({ weeks: 3, status: 'active' });
      // two missed in a row before the old run: it is gone
      expect(weeklyStreak(w([['2026-11-16', 50]]), 40, sun)).toMatchObject({ weeks: 0, status: 'none' });
    });

    it('below target is not on target; with no goal any learning counts', () => {
      expect(weeklyStreak(w([['2026-11-30', 39]]), 40, sun).weeks).toBe(0);
      expect(weeklyStreak(w([['2026-11-30', 1]]), null, sun)).toMatchObject({ weeks: 1, target_minutes: 1 });
    });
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
