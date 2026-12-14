/**
 * Reading an uploaded HR export (owner 2026-12-12). JSON: the HR system's own
 * answer, read by the provider (`fromExport`). CSV: a header row, then one
 * row per employee; comma, semicolon or tab separated, quotes and doubled
 * quotes, CRLF, a UTF-8 byte-order mark. Pure and unit-tested.
 */
import { HrError } from './providers/errors';
import { flattenRecord, type HrProvider, type HrRecord } from './providers/types';

export const MAX_FILE_ROWS = 20_000;

export class HrFileError extends Error {}

/**
 * Parse CSV text into raw rows (the header row first). Comma, semicolon or tab
 * separated (whichever splits the first line most), quotes and doubled quotes,
 * CRLF, a UTF-8 byte-order mark; blank lines dropped. Stops reading once more
 * than `maxRows` data rows are seen, so the caller can refuse a huge file
 * without holding all of it. Shared with the learning history import (0132).
 */
export function parseCsvTable(text: string, maxRows: number): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const delim = [',', ';', '\t'].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((v) => v.trim() !== '')) rows.push(row);
      row = [];
      if (rows.length > maxRows + 1) break;
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); if (row.some((v) => v.trim() !== '')) rows.push(row); }
  return rows;
}

/** Parse CSV text into rows keyed by the header. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows = parseCsvTable(text, MAX_FILE_ROWS);
  if (rows.length < 2) throw new HrFileError('The CSV file needs a header row and at least one employee.');
  const header = rows[0].map((h, i) => h.trim() || `Column ${i + 1}`);
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

const EMAILISH = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Employees from an uploaded file, as records the import understands. */
export function readExport(provider: HrProvider, fileName: string, content: string): HrRecord[] {
  const text = content.trim();
  const looksJson = /\.json$/i.test(fileName) || text.startsWith('{') || text.startsWith('[');
  let records: HrRecord[];
  if (looksJson) {
    let data: unknown;
    try { data = JSON.parse(text); } catch { throw new HrFileError('This file is not valid JSON. Upload the file exactly as it was exported, or a CSV.'); }
    try { records = provider.fromExport(data); } catch (e) {
      if (e instanceof HrError) throw new HrFileError(`This file doesn't look like a ${provider.name} export: no list of employees was found in it.`);
      throw e;
    }
  } else {
    const rows = parseCsv(text);
    records = rows.map((r, i) => {
      const idKey = provider.idKeys.find((k) => (r[k] ?? '') !== '');
      const email = Object.values(r).find((v) => EMAILISH.test(v));
      const id = idKey ? r[idKey] : email ? email.toLowerCase() : `row-${i + 1}`;
      return { id, data: flattenRecord(r) };
    });
  }
  if (records.length === 0) throw new HrFileError('No employees were found in this file.');
  if (records.length > MAX_FILE_ROWS) throw new HrFileError(`This file has more than ${MAX_FILE_ROWS.toLocaleString('en-GB')} employees. Split it into smaller files.`);
  const ids = new Set<string>();
  for (const r of records) {
    if (ids.has(r.id)) throw new HrFileError(`Two employees in this file share the id "${r.id.slice(0, 40)}". Each employee needs their own id.`);
    ids.add(r.id);
  }
  return records;
}
