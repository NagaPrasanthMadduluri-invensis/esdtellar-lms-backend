import {
  activityKey,
  excelSerialToDay,
  parseDay,
  parseHours,
  parseRow,
  parseScore,
  scoreColumnIsFraction,
  statusKind,
  type RowContext,
} from './history-parse';

const ctx: RowContext = { dateFormat: 'DMY', defaultHours: 1, sourceName: 'Cornerstone (legacy)', today: '2026-12-14', scoreIsFraction: false };
const row = (over: Record<string, string>) => ({ email: 'Priya@X.test', course: 'Fire Safety', completed_on: '2025-03-04', ...over });

describe('parseDay', () => {
  it.each([
    ['2025-03-04', '2025-03-04'],
    ['2025/3/4', '2025-03-04'],
    ['2025.03.04', '2025-03-04'],
    ['2025-03-04 10:30', '2025-03-04'],
    ['2025-03-04T10:30:00', '2025-03-04'],
    ['25/03/2025', '2025-03-25'],
    ['25-03-2025', '2025-03-25'],
    ['25.03.2025', '2025-03-25'],
    ['03/25/2025', '2025-03-25'],
    ['4 Mar 2025', '2025-03-04'],
    ['04-Mar-2025', '2025-03-04'],
    ['4 March, 2025', '2025-03-04'],
    ['4th Sept 2025', '2025-09-04'],
    ['Mar 4, 2025', '2025-03-04'],
    ['March 4 2025', '2025-03-04'],
    ['04/03/2025 10:30:00 AM', '2025-03-04'],
  ])('%s -> %s', (input, out) => expect(parseDay(input, 'DMY')).toBe(out));

  it('an ambiguous day/month pair follows the chosen format; YMD reads it day first', () => {
    expect(parseDay('03/04/2025', 'DMY')).toBe('2025-04-03');
    expect(parseDay('03/04/2025', 'MDY')).toBe('2025-03-04');
    expect(parseDay('03/04/2025', 'YMD')).toBe('2025-04-03');
    // Unambiguous pairs ignore the choice.
    expect(parseDay('13/04/2025', 'MDY')).toBe('2025-04-13');
    expect(parseDay('04/13/2025', 'DMY')).toBe('2025-04-13');
  });

  it('Excel serial numbers (date cells read raw), with a time fraction ignored', () => {
    expect(parseDay('45720')).toBe('2025-03-04');
    expect(parseDay('45720.75')).toBe('2025-03-04');
    expect(excelSerialToDay(32874)).toBe('1990-01-01');
    expect(excelSerialToDay(60)).toBeNull();
  });

  it('an ISO date-time with a zone is read on its India day', () => {
    expect(parseDay('2025-03-04T20:00:00Z')).toBe('2025-03-05');
    expect(parseDay('2025-03-04T10:00:00+05:30')).toBe('2025-03-04');
    expect(parseDay('2025-03-04T23:00:00-0500')).toBe('2025-03-05');
  });

  it('refuses dates that are not real or not dates', () => {
    for (const bad of ['31/02/2025', '2025-13-01', '00/01/2025', 'yesterday', '4 Foo 2025', '03/04/25', '']) {
      expect(parseDay(bad, 'DMY')).toBeNull();
    }
  });
});

describe('parseHours / parseScore / statusKind', () => {
  it('hours: decimals, comma decimals, H:MM, H:MM:SS, units, minutes', () => {
    expect(parseHours('1.5')).toBe(1.5);
    expect(parseHours('1,5')).toBe(1.5);
    expect(parseHours('1:30')).toBe(1.5);
    expect(parseHours('0:45')).toBe(0.75);
    expect(parseHours('2:00:00')).toBe(2);
    expect(parseHours('3 hrs')).toBe(3);
    expect(parseHours('90 min')).toBe(1.5);
    expect(parseHours('.5')).toBe(0.5);
    expect(parseHours('')).toBeNull();
    expect(parseHours('1:75')).toBeNaN();
    expect(parseHours('lots')).toBeNaN();
  });

  it('scores: %, comma decimal, empty, unreadable; a column of fractions is scaled only when ALL are <= 1', () => {
    expect(parseScore('85%')).toBe(85);
    expect(parseScore('85,5 %')).toBe(85.5);
    expect(parseScore('0.9')).toBe(0.9);
    expect(parseScore('')).toBeNull();
    expect(parseScore('A+')).toBeNaN();
    expect(scoreColumnIsFraction([0.9, 1, null, 0.45])).toBe(true);
    expect(scoreColumnIsFraction([0.9, 85])).toBe(false);
    expect(scoreColumnIsFraction([null])).toBe(false);
  });

  it('status: completed/passed/empty import; failed/incomplete/in progress skipped; anything else unknown', () => {
    for (const s of ['', 'Completed', 'PASSED', 'complete']) expect(statusKind(s)).toBe('import');
    for (const s of ['Failed', 'incomplete', 'In Progress', 'in_progress', 'Not Started']) expect(statusKind(s)).toBe('not_completed');
    expect(statusKind('maybe')).toBe('unknown');
  });
});

describe('parseRow', () => {
  it('a full row: email lower-cased, default provider and hours, key from provider + title + day', () => {
    const r = parseRow(2, row({}), ctx);
    expect(r).toMatchObject({ rowNo: 2, email: 'priya@x.test', course: 'Fire Safety', completedOn: '2025-03-04', hours: 1, score: null, provider: 'Cornerstone (legacy)', problem: null });
    expect(r.key).toBe(activityKey('Cornerstone (legacy)', 'Fire Safety', '2025-03-04'));
    // Case and spacing do not make a new course.
    expect(activityKey('cornerstone (LEGACY)', '  fire   SAFETY ', '2025-03-04')).toBe(r.key);
    expect(activityKey('Cornerstone (legacy)', 'Fire Safety', '2025-03-05')).not.toBe(r.key);
  });

  it('reads hours, scores (scaled when the column is fractions), provider and certificate fields', () => {
    const r = parseRow(3, row({ hours: '2:15', score: '0.8', provider: 'Udemy', certificate_number: 'C-123', certificate_expiry: '31/12/2027' }), { ...ctx, scoreIsFraction: true });
    expect(r).toMatchObject({ hours: 2.25, score: 80, provider: 'Udemy', certificateNumber: 'C-123', certificateExpiry: '2027-12-31', problem: null });
  });

  it.each([
    [{ email: 'not-an-email' }, 'The email address is not valid.'],
    [{ email: '' }, 'There is no email address or employee id.'],
    [{ course: '' }, 'The course name is missing.'],
    [{ course: 'x'.repeat(301) }, 'The course name is longer than 300 characters.'],
    [{ completed_on: '' }, 'The completion date is missing.'],
    [{ completed_on: '31/02/2025' }, 'The completion date could not be read.'],
    [{ completed_on: '2027-01-01' }, 'The completion date is in the future.'],
    [{ completed_on: '1989-12-31' }, 'The completion date is before 1990.'],
    [{ hours: '1001' }, 'The hours must be between 0 and 1000.'],
    [{ hours: 'abc' }, 'The hours could not be read.'],
    [{ score: '120' }, 'The score must be between 0 and 100.'],
    [{ score: 'A' }, 'The score could not be read.'],
    [{ status: 'pending review' }, 'The status "pending review" is not one this import understands.'],
    [{ certificate_expiry: 'soon' }, 'The certificate expiry date could not be read.'],
  ])('%j is an error: %s', (over, reason) => {
    expect(parseRow(2, row(over), ctx).problem).toEqual({ outcome: 'error', reason });
  });

  it('an invalid email with an employee id still goes ahead on the employee id', () => {
    expect(parseRow(2, row({ email: 'n/a', employee_id: 'E7' }), ctx)).toMatchObject({ email: null, employeeId: 'E7', problem: null });
  });

  it('failed / in progress rows are skipped (counted, not errors), even without a date', () => {
    expect(parseRow(2, row({ status: 'Failed' }), ctx).problem).toEqual({ outcome: 'skipped', reason: 'Skipped: not completed.' });
    expect(parseRow(2, row({ status: 'In progress', completed_on: '' }), ctx).problem).toEqual({ outcome: 'skipped', reason: 'Skipped: not completed.' });
  });
});
