/**
 * Reading a learning history file (contract D7): a CSV (UTF-8, comma or
 * semicolon, byte-order mark allowed) or the first sheet of an .xlsx, into a
 * header and string cells; then finding our columns by header name, alias or
 * the admin's own mapping. Pure and unit-tested; nothing here touches the
 * database or logs a cell.
 */
import * as XLSX from 'xlsx';

import { parseCsvTable } from '@/modules/hr-integrations/hr-file';

/** D7: at most this many bytes per upload. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** D7: at most this many data rows (the header not counted). */
export const MAX_ROWS = 50_000;

export type ImportErrorCode =
  | 'IMPORT_FILE_INVALID'
  | 'IMPORT_TOO_LARGE'
  | 'IMPORT_TOO_MANY_ROWS'
  | 'IMPORT_NO_ROWS'
  | 'IMPORT_MISSING_COLUMNS';

/** A file the preview refuses, with the contract's code and a sentence for the admin. */
export class ImportFileError extends Error {
  constructor(
    readonly code: ImportErrorCode,
    message: string,
    readonly extra: { missing?: string[]; headers?: string[] } = {},
  ) {
    super(message);
  }
}

export interface RawTable {
  headers: string[];
  /** Data rows, each as long as `headers`, cells trimmed strings ('' for empty). */
  rows: string[][];
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0];

function startsWith(buf: Buffer, magic: number[]): boolean {
  return buf.length >= magic.length && magic.every((b, i) => buf[i] === b);
}

/** Excel's own number for a cell, as text a person would type (no float noise, no exponent). */
function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return '';
    return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6)));
  }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  return String(v).trim();
}

/**
 * The file as a header and rows. `.xlsx` is recognised by its zip signature
 * (whatever the name says); an old binary `.xls` is refused with a sentence
 * that says what to do. Anything else is read as UTF-8 CSV.
 */
export function readTable(buffer: Buffer, fileName: string): RawTable {
  if (buffer.length === 0) throw new ImportFileError('IMPORT_NO_ROWS', 'This file is empty.');
  if (buffer.length > MAX_FILE_BYTES) {
    throw new ImportFileError('IMPORT_TOO_LARGE', 'This file is larger than 20 MB. Split it into smaller files.');
  }
  let grid: string[][];
  if (startsWith(buffer, ZIP_MAGIC)) {
    grid = readXlsx(buffer);
  } else if (startsWith(buffer, OLE_MAGIC) || /\.xls$/i.test(fileName)) {
    throw new ImportFileError('IMPORT_FILE_INVALID', 'This is an old Excel (.xls) file. Save it as .xlsx or CSV and upload it again.');
  } else if (/\.(xlsx|xlsm|zip|pdf|docx?)$/i.test(fileName)) {
    throw new ImportFileError('IMPORT_FILE_INVALID', 'This file could not be read. Upload a CSV or an Excel (.xlsx) file.');
  } else {
    const text = buffer.toString('utf8');
    if (text.includes('\u0000')) {
      throw new ImportFileError('IMPORT_FILE_INVALID', 'This file could not be read. Upload a CSV or an Excel (.xlsx) file.');
    }
    grid = parseCsvTable(text, MAX_ROWS);
  }
  grid = grid.filter((r) => r.some((c) => c.trim() !== ''));
  if (grid.length < 2) throw new ImportFileError('IMPORT_NO_ROWS', 'This file has no rows under its header row.');
  if (grid.length - 1 > MAX_ROWS) {
    throw new ImportFileError(
      'IMPORT_TOO_MANY_ROWS',
      `This file has more than ${MAX_ROWS.toLocaleString('en-GB')} rows. Split it into smaller files.`,
    );
  }
  const headers = grid[0].map((h, i) => h.replace(/^﻿/, '').trim() || `Column ${i + 1}`);
  const width = headers.length;
  const rows = grid.slice(1).map((r) => Array.from({ length: width }, (_, i) => (r[i] ?? '').trim()));
  return { headers, rows };
}

function readXlsx(buffer: Buffer): string[][] {
  let book: XLSX.WorkBook;
  try {
    // Raw values: a date cell stays its serial number (parsed below), never
    // re-printed in the US format Excel would use for display.
    book = XLSX.read(buffer, { type: 'buffer', cellDates: false, cellFormula: false, cellHTML: false, dense: true });
  } catch {
    throw new ImportFileError('IMPORT_FILE_INVALID', 'This Excel file could not be read. Save it again as .xlsx or CSV.');
  }
  const first = book.SheetNames[0];
  const sheet = first ? book.Sheets[first] : undefined;
  if (!sheet || !sheet['!ref']) throw new ImportFileError('IMPORT_NO_ROWS', 'The first sheet of this file is empty.');
  const range = XLSX.utils.decode_range(sheet['!ref']);
  if (range.e.r - range.s.r > MAX_ROWS + 1) {
    throw new ImportFileError(
      'IMPORT_TOO_MANY_ROWS',
      `This file has more than ${MAX_ROWS.toLocaleString('en-GB')} rows. Split it into smaller files.`,
    );
  }
  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: '', blankrows: false });
  return rows.map((r) => r.map(cellText));
}

/* ───────────────────────── columns ───────────────────────── */

/** Our column keys, in the order the contract lists them. */
export const COLUMN_KEYS = [
  'email',
  'employee_id',
  'course',
  'completed_on',
  'status',
  'score',
  'hours',
  'provider',
  'certificate_number',
  'certificate_expiry',
] as const;
export type ColumnKey = (typeof COLUMN_KEYS)[number];

/** Header names each key answers to (compared after `normHeader`). */
export const COLUMN_ALIASES: Record<ColumnKey, string[]> = {
  email: ['email', 'learner email', 'user email', 'email address', 'e mail', 'mail'],
  employee_id: ['employee id', 'emp id', 'employee code', 'employee number', 'employee no'],
  course: ['course', 'course name', 'course title', 'title', 'activity', 'activity name'],
  completed_on: ['completed on', 'completion date', 'completed date', 'date completed', 'completed', 'completed at'],
  status: ['status', 'completion status', 'result'],
  score: ['score', 'score %', 'score (%)', 'percentage', 'grade'],
  hours: ['hours', 'duration', 'time spent', 'duration hours', 'duration (hours)', 'learning hours'],
  provider: ['provider', 'source', 'vendor', 'platform'],
  certificate_number: ['certificate number', 'certificate no', 'certificate id', 'certificate'],
  certificate_expiry: ['certificate expiry', 'certificate expiry date', 'certificate expires', 'expiry date', 'expires on'],
};

/** Lower case, `_` and `-` as spaces, single spaces. "Course_Title" -> "course title". */
export function normHeader(h: string): string {
  return h.replace(/^﻿/, '').toLowerCase().replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface ColumnMap {
  /** Our key -> the index of their column. */
  index: Partial<Record<ColumnKey, number>>;
  /** Our key -> their header, for the preview. */
  detected: Partial<Record<ColumnKey, string>>;
  /** Their headers nothing was mapped to. */
  unmapped: string[];
  headers: string[];
}

/**
 * Find our columns. The admin's `mapping` ({ our key: their header }) wins;
 * a key mapped to '' or null is left out on purpose. Every other key is found
 * by alias. A mapping naming a header the file does not have is refused with
 * IMPORT_MISSING_COLUMNS, as is a file without course, completion date, and
 * email or employee id.
 */
export function mapColumns(headers: string[], mapping: Record<string, string | null> | null | undefined): ColumnMap {
  const norm = headers.map(normHeader);
  const index: Partial<Record<ColumnKey, number>> = {};
  const used = new Set<number>();
  const cleared = new Set<ColumnKey>();
  for (const [key, header] of Object.entries(mapping ?? {})) {
    if (!(COLUMN_KEYS as readonly string[]).includes(key)) continue;
    const k = key as ColumnKey;
    if (header === null || header === undefined || String(header).trim() === '') {
      cleared.add(k);
      continue;
    }
    let at = headers.indexOf(String(header));
    if (at < 0) at = norm.indexOf(normHeader(String(header)));
    if (at < 0) {
      throw new ImportFileError('IMPORT_MISSING_COLUMNS', `This file has no column called "${String(header).slice(0, 80)}".`, {
        missing: [k],
        headers,
      });
    }
    index[k] = at;
    used.add(at);
  }
  for (const key of COLUMN_KEYS) {
    if (index[key] !== undefined || cleared.has(key)) continue;
    const aliases = COLUMN_ALIASES[key];
    const at = norm.findIndex((h, i) => !used.has(i) && aliases.includes(h));
    if (at >= 0) {
      index[key] = at;
      used.add(at);
    }
  }
  const missing: string[] = [];
  if (index.email === undefined && index.employee_id === undefined) missing.push('email');
  if (index.course === undefined) missing.push('course');
  if (index.completed_on === undefined) missing.push('completed_on');
  if (missing.length) {
    const names: Record<string, string> = { email: 'email (or employee id)', course: 'course', completed_on: 'completion date' };
    throw new ImportFileError(
      'IMPORT_MISSING_COLUMNS',
      `This file needs a column for ${missing.map((m) => names[m]).join(', ')}. Match the columns and try again.`,
      { missing, headers },
    );
  }
  const detected: Partial<Record<ColumnKey, string>> = {};
  for (const key of COLUMN_KEYS) if (index[key] !== undefined) detected[key] = headers[index[key]!];
  return { index, detected, unmapped: headers.filter((_, i) => !used.has(i)), headers };
}

/** One row's cells under our keys ('' when the column is absent). */
export function pick(row: string[], map: ColumnMap): Record<ColumnKey, string> {
  const out = {} as Record<ColumnKey, string>;
  for (const key of COLUMN_KEYS) {
    const i = map.index[key];
    out[key] = i === undefined ? '' : (row[i] ?? '').trim();
  }
  return out;
}
