import {
  addDays,
  bucketsFor,
  daysInclusive,
  dueInRange,
  isIsoDay,
  longestRun,
  overdueInRange,
  previousWindow,
  rangeGoalMinutes,
  RangeRuleError,
  resolveRange,
  rowAttention,
  weeksOverlapping,
  yearBefore,
} from './range';

const TODAY = '2026-12-09';

function refused(from?: string | null, to?: string | null, today = TODAY): RangeRuleError {
  try {
    resolveRange(from, to, today);
  } catch (error) {
    if (error instanceof RangeRuleError) return error;
    throw error;
  }
  throw new Error(`expected ${from}..${to} to be refused`);
}

describe('resolveRange', () => {
  it('defaults to the last 30 days, today included', () => {
    expect(resolveRange(undefined, undefined, TODAY)).toEqual({ from: '2026-11-10', to: TODAY, days: 30 });
    expect(resolveRange('', null, TODAY)).toEqual({ from: '2026-11-10', to: TODAY, days: 30 });
  });

  it('accepts today alone, and from = to', () => {
    expect(resolveRange(TODAY, TODAY, TODAY)).toEqual({ from: TODAY, to: TODAY, days: 1 });
    expect(resolveRange('2026-03-01', '2026-03-01', TODAY).days).toBe(1);
  });

  it('accepts exactly 30 and 60 days', () => {
    expect(resolveRange('2026-11-10', TODAY, TODAY).days).toBe(30);
    expect(resolveRange('2026-10-11', TODAY, TODAY).days).toBe(60);
  });

  it('allows up to the day after the same day a year before, and refuses that day', () => {
    expect(resolveRange('2025-12-10', TODAY, TODAY).days).toBe(365);
    const e = refused('2025-12-09', TODAY);
    expect(e.code).toBe('RANGE_TOO_LONG');
    expect(Object.keys(e.errors)).toEqual(['from']);
  });

  it('treats a leap day as 28 February a year before', () => {
    expect(yearBefore('2024-02-29')).toBe('2023-02-28');
    expect(refused('2023-02-28', '2024-02-29', '2024-03-01').code).toBe('RANGE_TOO_LONG');
    expect(resolveRange('2023-03-01', '2024-02-29', '2024-03-01').days).toBe(366);
  });

  it('refuses a date that is not real, on the field that is wrong', () => {
    const bad = refused('2026-02-30', TODAY);
    expect(bad.code).toBe('RANGE_INVALID');
    expect(Object.keys(bad.errors)).toEqual(['from']);
    expect(Object.keys(refused('2026-11-01', '9 Dec 2026').errors)).toEqual(['to']);
  });

  it('refuses only one of the two dates', () => {
    expect(refused('2026-11-01', undefined).errors).toHaveProperty('to');
    expect(refused(undefined, '2026-11-01').errors).toHaveProperty('from');
  });

  it('refuses from after to on the end date', () => {
    const e = refused('2026-12-05', '2026-12-01');
    expect(e.code).toBe('RANGE_INVALID');
    expect(e.errors).toHaveProperty('to');
  });

  it('refuses a range ending after today', () => {
    const e = refused('2026-12-01', '2026-12-10');
    expect(e.code).toBe('RANGE_FUTURE');
    expect(e.errors).toHaveProperty('to');
  });
});

describe('day arithmetic', () => {
  it('counts both ends and crosses months and years', () => {
    expect(daysInclusive('2026-11-10', '2026-12-09')).toBe(30);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(isIsoDay('2024-02-29')).toBe(true);
    expect(isIsoDay('2026-02-29')).toBe(false);
  });

  it('gives the window of the same length just before', () => {
    expect(previousWindow('2026-11-10', '2026-12-09')).toEqual({ from: '2026-10-11', to: '2026-11-09' });
    expect(previousWindow(TODAY, TODAY)).toEqual({ from: '2026-12-08', to: '2026-12-08' });
  });
});

describe('bucketsFor', () => {
  const covers = (from: string, to: string) => {
    const { items } = bucketsFor(from, to);
    expect(items[0].start).toBe(from);
    expect(items[items.length - 1].end).toBe(to);
    for (let i = 1; i < items.length; i += 1) {
      expect(items[i].start).toBe(addDays(items[i - 1].end, 1));
    }
  };

  it('uses days up to 31 days', () => {
    const b = bucketsFor('2026-11-09', TODAY);
    expect(b.unit).toBe('day');
    expect(b.items).toHaveLength(31);
    expect(b.items[0]).toEqual({ start: '2026-11-09', end: '2026-11-09', label: '9 Nov' });
    covers('2026-11-09', TODAY);
  });

  it('uses 7-day blocks from 32 to 183 days', () => {
    const at32 = bucketsFor(addDays(TODAY, -31), TODAY);
    expect(at32.unit).toBe('week');
    expect(at32.items).toHaveLength(5);
    expect(at32.items[4].end).toBe(TODAY);
    expect(bucketsFor(addDays(TODAY, -182), TODAY).unit).toBe('week');
    covers(addDays(TODAY, -182), TODAY);
  });

  it('uses calendar months clipped to the range from 184 days', () => {
    const from = addDays(TODAY, -183);
    const b = bucketsFor(from, TODAY);
    expect(b.unit).toBe('month');
    expect(b.items[0].start).toBe(from);
    expect(b.items[0].end).toBe('2026-06-30');
    expect(b.items[b.items.length - 1]).toEqual({ start: '2026-12-01', end: TODAY, label: 'Dec 2026' });
    covers(from, TODAY);
  });
});

describe('longestRun', () => {
  it('counts only days inside the range', () => {
    const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-05', '2026-12-06'];
    expect(longestRun(days, '2026-12-01', TODAY)).toBe(2);
    expect(longestRun(days, '2026-11-01', TODAY)).toBe(3);
    expect(longestRun([], '2026-11-01', TODAY)).toBe(0);
  });

  it('ignores duplicates and order', () => {
    expect(longestRun(['2026-12-03', '2026-12-02', '2026-12-03', '2026-12-04'], '2026-12-01', TODAY)).toBe(3);
  });
});

describe('goal scaling and weeks', () => {
  it('scales the monthly goal by days / 30', () => {
    expect(rangeGoalMinutes(10, 30)).toBe(600);
    expect(rangeGoalMinutes(10, 60)).toBe(1200);
    expect(rangeGoalMinutes(10, 1)).toBe(20);
  });

  it('lists the Monday of every week the range touches', () => {
    // 2026-12-09 is a Wednesday.
    expect(weeksOverlapping('2026-11-30', TODAY)).toEqual(['2026-11-30', '2026-12-07']);
    expect(weeksOverlapping(TODAY, TODAY)).toEqual(['2026-12-07']);
  });
});

describe('overdueInRange', () => {
  const from = '2026-11-10';
  const to = TODAY;

  it('is overdue when a due date passed and the course is not done', () => {
    expect(overdueInRange([{ due: '2026-11-20', replacedOn: null }], null, from, to)).toBe(true);
    expect(overdueInRange([{ due: '2026-10-01', replacedOn: null }], null, from, to)).toBe(true);
  });

  it('is not overdue when the due date is the last day of the range', () => {
    expect(overdueInRange([{ due: to, replacedOn: null }], null, from, to)).toBe(false);
  });

  it('is not overdue when the old date was replaced before the range', () => {
    const history = [
      { due: '2026-10-01', replacedOn: '2026-10-05' },
      { due: '2026-12-31', replacedOn: null },
    ];
    expect(overdueInRange(history, null, from, to)).toBe(false);
  });

  it('is overdue when the old date was replaced inside the range', () => {
    const history = [
      { due: '2026-11-01', replacedOn: '2026-11-15' },
      { due: '2026-12-31', replacedOn: null },
    ];
    expect(overdueInRange(history, null, from, to)).toBe(true);
  });

  it('is not overdue when completed on or before the due date', () => {
    expect(overdueInRange([{ due: '2026-11-20', replacedOn: null }], '2026-11-20', from, to)).toBe(false);
  });

  it('is overdue when completed after the due date, inside the range', () => {
    expect(overdueInRange([{ due: '2026-11-20', replacedOn: null }], '2026-11-25', from, to)).toBe(true);
  });

  it('is not overdue in the range when completed late but before the range', () => {
    expect(overdueInRange([{ due: '2026-10-01', replacedOn: null }], '2026-10-20', from, to)).toBe(false);
  });
});

describe('dueInRange and rowAttention', () => {
  it('is due when a due date in force falls in the range and the course is not done by to', () => {
    expect(dueInRange([{ due: '2026-12-01', replacedOn: null }], null, '2026-11-10', TODAY)).toBe(true);
    expect(dueInRange([{ due: '2026-12-01', replacedOn: null }], '2026-12-01', '2026-11-10', TODAY)).toBe(false);
    expect(dueInRange([{ due: '2027-01-01', replacedOn: null }], null, '2026-11-10', TODAY)).toBe(false);
    // Replaced before it came.
    expect(dueInRange([{ due: '2026-12-01', replacedOn: '2026-11-20' }], null, '2026-11-10', TODAY)).toBe(false);
  });

  it('lists overdue, then not passed; due only when not overdue', () => {
    expect(rowAttention({ overdue: true, notPassed: true, due: true })).toEqual(['overdue', 'notPassed']);
    expect(rowAttention({ overdue: false, notPassed: false, due: true })).toEqual(['due']);
    expect(rowAttention({ overdue: false, notPassed: false, due: false })).toEqual([]);
  });
});
