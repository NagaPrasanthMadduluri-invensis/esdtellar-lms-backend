import { errorReportLine, safeCell, toCsv } from './history-csv';

describe('error report CSV', () => {
  it('neutralises formula cells (= + - @, tab, carriage return) with a leading quote', () => {
    expect(safeCell('=HYPERLINK("http://evil","x")')).toBe('"\'=HYPERLINK(""http://evil"",""x"")"');
    expect(safeCell('+1+1')).toBe("'+1+1");
    expect(safeCell('-2')).toBe("'-2");
    expect(safeCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(safeCell('\tcmd')).toBe("'\tcmd");
    expect(safeCell('Excel 101')).toBe('Excel 101');
    expect(safeCell(null)).toBe('');
  });

  it('quotes commas, quotes, semicolons and line breaks; starts with a BOM; CRLF lines', () => {
    const out = toCsv(['A', 'B'], [['x, y', 'say "hi"'], ['a;b', 'line\nbreak']]);
    expect(out).toBe('﻿A,B\r\n"x, y","say ""hi"""\r\n"a;b","line\nbreak"\r\n');
  });

  it('a report line keeps the cells as the file had them, with outcome and reason', () => {
    expect(errorReportLine({ row_no: 7, raw: { email: '=cmd', course: 'Fire', completed_on: '31/02/2025' }, outcome: 'error', reason: 'The completion date could not be read.' }))
      .toEqual([7, '=cmd', '', 'Fire', '31/02/2025', '', '', '', 'Error', 'The completion date could not be read.']);
  });
});
