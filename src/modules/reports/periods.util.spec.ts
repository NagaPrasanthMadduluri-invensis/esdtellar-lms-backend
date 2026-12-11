import { RangeRuleError } from '@/modules/progress-range/range';

import { previousReportWindow, REPORT_WINDOWS, reportWindow, resolveReportRange } from './periods.util';

const TODAY = new Date(2026, 11, 11);

function refused(from: string | undefined, to: string | undefined, today = '2026-12-11'): RangeRuleError {
  try {
    resolveReportRange(from, to, today);
  } catch (e) {
    return e as RangeRuleError;
  }
  throw new Error('expected the range to be refused');
}

describe('report windows (2026-12-11 custom period)', () => {
  it('offers custom dates after the four named periods', () => {
    expect(REPORT_WINDOWS.map((w) => w.key)).toEqual(['month', 'quarter', 'year', 'all', 'custom']);
  });

  it('names a custom range by its days', () => {
    expect(reportWindow('custom', TODAY, { from: '2026-10-01', to: '2026-10-31' })).toEqual({
      key: 'custom',
      from: '2026-10-01',
      to: '2026-10-31',
      label: '1 Oct 2026 – 31 Oct 2026',
    });
  });

  it('keeps last quarter as the last complete quarter', () => {
    const w = reportWindow('quarter', TODAY);
    expect([w.from, w.to]).toEqual(['2026-07-01', '2026-09-30']);
  });

  it('compares with the calendar period before', () => {
    expect(previousReportWindow(reportWindow('month', TODAY))).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
    expect(previousReportWindow(reportWindow('quarter', TODAY))).toMatchObject({ from: '2026-04-01', to: '2026-06-30' });
    expect(previousReportWindow(reportWindow('year', TODAY))).toMatchObject({ from: '2025-01-01', to: '2025-12-31' });
    expect(previousReportWindow(reportWindow('all', TODAY))).toBeNull();
  });

  it('compares a custom range with as many days just before it', () => {
    const w = reportWindow('custom', TODAY, { from: '2026-10-01', to: '2026-10-31' });
    expect(previousReportWindow(w)).toMatchObject({ from: '2026-08-31', to: '2026-09-30' });
  });

  it('a month before March is February, whatever its length', () => {
    const march = reportWindow('month', new Date(2026, 2, 15));
    expect(previousReportWindow(march)).toMatchObject({ from: '2026-02-01', to: '2026-02-28' });
  });
});

describe('resolveReportRange', () => {
  it('accepts a range up to today', () => {
    expect(resolveReportRange('2026-01-01', '2026-12-11', '2026-12-11')).toEqual({ from: '2026-01-01', to: '2026-12-11' });
  });

  it('refuses a missing, unreal or reversed range on the right field', () => {
    expect(refused(undefined, '2026-10-31').errors.from).toBeDefined();
    expect(refused('2026-10-01', undefined).errors.to).toBeDefined();
    expect(refused('2026-02-30', '2026-10-31').code).toBe('RANGE_INVALID');
    expect(refused('2026-11-01', '2026-10-31').errors.to).toMatch(/on or after/);
  });

  it('refuses a range that ends after today', () => {
    expect(refused('2026-12-01', '2026-12-12').code).toBe('RANGE_FUTURE');
  });

  it('allows three years and refuses longer', () => {
    expect(resolveReportRange('2023-12-12', '2026-12-11', '2026-12-11').from).toBe('2023-12-12');
    expect(refused('2023-12-11', '2026-12-11').code).toBe('RANGE_TOO_LONG');
  });
});
