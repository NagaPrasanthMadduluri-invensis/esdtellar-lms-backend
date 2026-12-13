import { buildPeriods } from '@/modules/reports/periods.util';

import { kpiSeries } from './kpi-series';

const row = (day: string, rate: number, prog: number, over: number) => ({
  day, completion_rate: rate, in_progress: prog, overdue: over,
});

describe('kpiSeries', () => {
  const today = new Date('2026-12-13T12:00:00+05:30');

  it('takes the last stored day of each month, and null where nothing was stored', () => {
    const periods = buildPeriods('monthly', '2026-09-01', '2026-12-13', today);
    const s = kpiSeries(periods, [
      row('2026-10-05', 40, 9, 20),
      row('2026-10-31', 45, 8, 18),
      row('2026-12-12', 50, 7, 12),
      row('2026-12-13', 52, 6, 11),
    ], 'monthly');
    const at = (k: string) => periods.findIndex((p) => p.key === k);
    expect(s.completionRate[at('2026-10')]).toBe(45);
    expect(s.overdue[at('2026-10')]).toBe(18);
    expect(s.completionRate[at('2026-11')]).toBeNull();
    expect(s.inProgress[at('2026-12')]).toBe(6);
    expect(s.completionRate).toHaveLength(periods.length);
  });

  it('a quarter takes the last day of its last month that has one', () => {
    const periods = buildPeriods('quarterly', '2026-07-01', '2026-12-13', today);
    const s = kpiSeries(periods, [row('2026-08-20', 30, 3, 9), row('2026-07-02', 10, 1, 1)], 'quarterly');
    const q3 = periods.findIndex((p) => p.months.includes('2026-08'));
    expect(s.completionRate[q3]).toBe(30);
  });

  it('keys weeks by their Monday', () => {
    const periods = buildPeriods('weekly', '2026-11-20', '2026-12-13', today);
    // Sun 13 Dec 2026 belongs to the week starting Mon 7 Dec.
    const s = kpiSeries(periods, [row('2026-12-13', 60, 2, 4)], 'weekly');
    const wk = periods.findIndex((p) => p.key === '2026-12-07');
    expect(wk).toBeGreaterThanOrEqual(0);
    expect(s.overdue[wk]).toBe(4);
  });

  it('returns all nulls with no records', () => {
    const periods = buildPeriods('monthly', '2026-09-01', '2026-12-13', today);
    expect(kpiSeries(periods, [], 'monthly').overdue.every((v) => v === null)).toBe(true);
  });
});
