/**
 * The error report (contract D9): rejected rows with their reason, as CSV the
 * admin opens in Excel. Every cell that a spreadsheet would read as a formula
 * (= + - @, or a leading tab or carriage return) is prefixed with ' so it is
 * shown as text and never run (CSV injection).
 */

const FORMULA_START = /^[=+\-@\t\r]/;

export function safeCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  // The byte-order mark makes Excel read the file as UTF-8 (names with accents).
  return `﻿${[header, ...rows].map((r) => r.map(safeCell).join(',')).join('\r\n')}\r\n`;
}

export const ERROR_REPORT_HEADER = [
  'Row', 'Email', 'Employee ID', 'Course', 'Completed on', 'Hours', 'Score', 'Provider', 'Outcome', 'Reason',
];

const OUTCOME_LABEL: Record<string, string> = { unmatched: 'Not matched', skipped: 'Skipped', error: 'Error' };

/** One report line from a staged row: the cells as the file had them, then what happened. */
export function errorReportLine(r: {
  row_no: number; raw: Record<string, string>; outcome: string; reason: string | null;
}): unknown[] {
  const raw = r.raw ?? {};
  return [
    r.row_no, raw.email ?? '', raw.employee_id ?? '', raw.course ?? '', raw.completed_on ?? '',
    raw.hours ?? '', raw.score ?? '', raw.provider ?? '', OUTCOME_LABEL[r.outcome] ?? r.outcome, r.reason ?? '',
  ];
}
