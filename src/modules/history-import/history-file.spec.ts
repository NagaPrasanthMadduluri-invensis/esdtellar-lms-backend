import * as XLSX from 'xlsx';

import { ImportFileError, mapColumns, MAX_FILE_BYTES, MAX_ROWS, normHeader, pick, readTable } from './history-file';

const csv = (s: string) => Buffer.from(s, 'utf8');

function xlsx(rows: unknown[][]): Buffer {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Export');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['ignored']]), 'Second');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof ImportFileError ? e.code : 'other';
  }
  return undefined;
}

describe('readTable', () => {
  it('reads comma CSV with a byte-order mark, CRLF and quoted fields (commas, quotes, line breaks)', () => {
    const t = readTable(csv('﻿Email,Course,Completed\r\na@x.test,"Excel, Advanced",2025-03-04\r\nb@x.test,"Say ""hi""\nagain",04/03/2025\r\n'), 'f.csv');
    expect(t.headers).toEqual(['Email', 'Course', 'Completed']);
    expect(t.rows).toEqual([
      ['a@x.test', 'Excel, Advanced', '2025-03-04'],
      ['b@x.test', 'Say "hi"\nagain', '04/03/2025'],
    ]);
  });

  it('reads semicolon CSV (European Excel) and pads short rows', () => {
    const t = readTable(csv('email;course;completed on;score\na@x.test;Safety;1,5\n\nb@x.test;Fire\n'), 'f.csv');
    expect(t.headers).toEqual(['email', 'course', 'completed on', 'score']);
    expect(t.rows).toEqual([['a@x.test', 'Safety', '1,5', ''], ['b@x.test', 'Fire', '', '']]);
  });

  it('reads the FIRST sheet of an .xlsx, numbers as typed and date cells as their serial number', () => {
    const t = readTable(xlsx([['Email', 'Course Title', 'Completion Date', 'Hours'], ['a@x.test', 'GDPR', 45720, 1.5], ['b@x.test', 'Fire', '04/03/2025', '1:30']]), 'export.xlsx');
    expect(t.headers).toEqual(['Email', 'Course Title', 'Completion Date', 'Hours']);
    expect(t.rows[0]).toEqual(['a@x.test', 'GDPR', '45720', '1.5']);
    expect(t.rows[1]).toEqual(['b@x.test', 'Fire', '04/03/2025', '1:30']);
  });

  it('recognises an .xlsx by its contents even with a .csv name', () => {
    const t = readTable(xlsx([['Email', 'Course', 'Date'], ['a@x.test', 'X', '2025-01-01']]), 'renamed.csv');
    expect(t.rows).toHaveLength(1);
  });

  it('refuses old .xls, broken Excel, empty files, header-only files, too many rows and too many bytes', () => {
    expect(codeOf(() => readTable(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2]), 'old.xls'))).toBe('IMPORT_FILE_INVALID');
    expect(codeOf(() => readTable(Buffer.from([0x50, 0x4b, 0x03, 0x04, 9, 9, 9]), 'x.xlsx'))).toBe('IMPORT_FILE_INVALID');
    expect(codeOf(() => readTable(csv(''), 'a.csv'))).toBe('IMPORT_NO_ROWS');
    expect(codeOf(() => readTable(csv('email,course,date\n'), 'a.csv'))).toBe('IMPORT_NO_ROWS');
    const many = 'email,course,date\n' + 'a@x.test,C,2025-01-01\n'.repeat(MAX_ROWS + 1);
    expect(codeOf(() => readTable(csv(many), 'a.csv'))).toBe('IMPORT_TOO_MANY_ROWS');
    expect(codeOf(() => readTable(Buffer.alloc(MAX_FILE_BYTES + 1, 0x61), 'a.csv'))).toBe('IMPORT_TOO_LARGE');
    // Exactly the limit of rows is fine.
    const ok = 'email,course,date\n' + 'a@x.test,C,2025-01-01\n'.repeat(MAX_ROWS);
    expect(readTable(csv(ok), 'a.csv').rows).toHaveLength(MAX_ROWS);
  });
});

describe('mapColumns', () => {
  it('finds columns by name or alias, whatever the case, underscores or hyphens', () => {
    const m = mapColumns(
      ['Learner Email', 'EMP_ID', 'Course-Title', 'Date Completed', 'Completion Status', 'Score %', 'Time Spent', 'Vendor', 'Certificate Number', 'Certificate Expiry', 'Dept'],
      null,
    );
    expect(m.detected).toEqual({
      email: 'Learner Email', employee_id: 'EMP_ID', course: 'Course-Title', completed_on: 'Date Completed',
      status: 'Completion Status', score: 'Score %', hours: 'Time Spent', provider: 'Vendor',
      certificate_number: 'Certificate Number', certificate_expiry: 'Certificate Expiry',
    });
    expect(m.unmapped).toEqual(['Dept']);
    expect(normHeader(' Course__Title ')).toBe('course title');
  });

  it('the admin mapping wins, can name any header, and can leave a key out on purpose', () => {
    const m = mapColumns(['Mail', 'Programme', 'When', 'Result'], { email: 'Mail', course: 'programme', completed_on: 'When', status: '' });
    expect(m.detected).toEqual({ email: 'Mail', course: 'Programme', completed_on: 'When' });
    expect(m.unmapped).toEqual(['Result']);
    expect(pick(['a@x.test', 'Fire', '2025-01-01', 'failed'], m)).toMatchObject({ email: 'a@x.test', course: 'Fire', completed_on: '2025-01-01', status: '' });
  });

  it('employee id alone is enough to identify people', () => {
    expect(mapColumns(['Employee Code', 'Course', 'Completed'], null).detected.employee_id).toBe('Employee Code');
  });

  it('refuses a file without course, date, or email/employee id, naming what is missing and the headers', () => {
    try {
      mapColumns(['Name', 'Dept'], null);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ImportFileError);
      expect((e as ImportFileError).code).toBe('IMPORT_MISSING_COLUMNS');
      expect((e as ImportFileError).extra).toEqual({ missing: ['email', 'course', 'completed_on'], headers: ['Name', 'Dept'] });
    }
    expect(codeOf(() => mapColumns(['Email', 'Course', 'Date'], { completed_on: 'Nope' }))).toBe('IMPORT_MISSING_COLUMNS');
  });
});
