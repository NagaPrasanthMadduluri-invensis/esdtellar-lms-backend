/**
 * Reading one row's values (contract D7): dates in every format an LMS export
 * uses, hours as decimals or "H:MM", scores as 0-100 or 0-1, and the status
 * column. Pure: today's date is passed in, so the specs are deterministic.
 */
import { createHash } from 'node:crypto';

export const DATE_FORMATS = ['DMY', 'MDY', 'YMD'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

/** D7: a completion before this day is refused as an error. */
export const EARLIEST_DAY = '1990-01-01';
export const MAX_HOURS = 1000;
export const MAX_COURSE_CHARS = 300;
export const MAX_PROVIDER_CHARS = 120;
export const MAX_CERTIFICATE_CHARS = 100;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** `YYYY-MM-DD` when y/m/d is a real calendar day, else null. */
function ymd(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 1000 || y > 9999 || m < 1 || m > 12 || d < 1) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Excel's serial day number (1900 system: day 1 = 1900-01-01, with Lotus's leap-year bug). */
export function excelSerialToDay(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 61 || serial > 2_958_465) return null;
  const ms = Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** The India day of an instant (the product's day, BACKEND_STRUCTURE §6.5). */
function indiaDay(ms: number): string {
  return new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
}

function monthOf(name: string): number | null {
  const k = name.toLowerCase().replace(/\.$/, '');
  return MONTHS[k] ?? MONTHS[k.slice(0, 3)] ?? null;
}

/**
 * A completion date as `YYYY-MM-DD`, or null when it cannot be read.
 * Accepts: YYYY-MM-DD (or with / or .), DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY,
 * MM/DD/YYYY, "4 Mar 2025", "04-Mar-2025", "March 4, 2025", Excel serial
 * numbers, and ISO date-times (an instant with a zone is read on its India
 * day). A day/month pair that could be either way round (03/04/2025) is read
 * in `format` (DMY unless the admin chose otherwise; YMD falls back to DMY for
 * such a pair, since a year-first date is never ambiguous). A trailing time
 * after a date ("04/03/2025 10:30") is ignored.
 */
export function parseDay(input: string, format: DateFormat = 'DMY'): string | null {
  const s = input.trim();
  if (!s) return null;

  // Excel serial number (a date cell read raw, or exported unformatted).
  if (/^\d{2,7}(\.\d+)?$/.test(s)) return excelSerialToDay(Number(s));

  // ISO date-time with a zone: the India day of that instant.
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})$/i.exec(s);
  if (iso) {
    const ms = Date.parse(`${iso[1]}-${iso[2]}-${iso[3]}T${iso[4]}:${iso[5]}:${iso[6] ?? '00'}${iso[7].toUpperCase() === 'Z' ? 'Z' : iso[7].length === 5 ? `${iso[7].slice(0, 3)}:${iso[7].slice(3)}` : iso[7]}`);
    if (Number.isNaN(ms)) return null;
    if (!ymd(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return null;
    return indiaDay(ms);
  }

  // Drop a trailing time of day: "2025-03-04 10:30", "04/03/2025 10:30:00 AM", "2025-03-04T10:30".
  const dateOnly = s.replace(/(?:[T ]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[ap]\.?m\.?)?)$/i, '').trim();

  // Year first: 2025-03-04, 2025/03/04, 2025.03.04.
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(dateOnly);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));

  // Numeric day and month, year last: 04/03/2025, 4-3-2025, 04.03.2025.
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(dateOnly);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = Number(m[3]);
    if (a > 12 && b <= 12) return ymd(y, b, a);
    if (b > 12 && a <= 12) return ymd(y, a, b);
    return format === 'MDY' ? ymd(y, a, b) : ymd(y, b, a);
  }

  // Month by name, day first: "4 Mar 2025", "04-Mar-2025", "4 March, 2025", "4th March 2025".
  m = /^(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]+([A-Za-z]{3,9}\.?)[\s\-/.,]+(\d{4})$/.exec(dateOnly);
  if (m) {
    const mon = monthOf(m[2]);
    return mon ? ymd(Number(m[3]), mon, Number(m[1])) : null;
  }
  // Month by name, month first: "Mar 4, 2025", "March 4 2025".
  m = /^([A-Za-z]{3,9}\.?)[\s\-/.]+(\d{1,2})(?:st|nd|rd|th)?[\s,\-/.]+(\d{4})$/.exec(dateOnly);
  if (m) {
    const mon = monthOf(m[1]);
    return mon ? ymd(Number(m[3]), mon, Number(m[2])) : null;
  }
  return null;
}

/** Hours from "1.5", "1,5", "1:30", "1.5 h", "90 min". null = empty, NaN = unreadable. */
export function parseHours(input: string): number | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;
  let m = /^(\d{1,4}):([0-5]\d)(?::([0-5]\d))?$/.exec(s);
  if (m) return Number(m[1]) + Number(m[2]) / 60 + Number(m[3] ?? 0) / 3600;
  m = /^(\d+(?:[.,]\d+)?)\s*(?:m|min|mins|minutes?)$/.exec(s);
  if (m) return Number(m[1].replace(',', '.')) / 60;
  m = /^(\d+(?:[.,]\d+)?)\s*(?:h|hr|hrs|hours?)?$/.exec(s);
  if (m) return Number(m[1].replace(',', '.'));
  m = /^[.,](\d+)$/.exec(s);
  if (m) return Number(`0.${m[1]}`);
  return Number.NaN;
}

/** A score as written ("85", "85%", "0.85", "85,5"). null = empty, NaN = unreadable. */
export function parseScore(input: string): number | null {
  const s = input.trim().replace(/\s*%$/, '');
  if (!s) return null;
  if (!/^-?\d+(?:[.,]\d+)?$|^[.,]\d+$/.test(s)) return Number.NaN;
  return Number(s.replace(',', '.').replace(/^\./, '0.'));
}

/**
 * D7: a 0-1 score column is a fraction, scaled x100 — but only when EVERY score
 * in the column is at most 1, so one "1" among "85" and "92" stays 1 %.
 */
export function scoreColumnIsFraction(scores: Array<number | null>): boolean {
  const real = scores.filter((s): s is number => s !== null && Number.isFinite(s));
  return real.length > 0 && real.every((s) => s >= 0 && s <= 1);
}

export type StatusKind = 'import' | 'not_completed' | 'unknown';

const IMPORT_STATUSES = new Set(['', 'completed', 'complete', 'passed', 'pass', 'done', 'finished', 'satisfied', 'attended', 'yes']);
const SKIP_STATUSES = new Set([
  'failed', 'fail', 'incomplete', 'not completed', 'in progress', 'inprogress', 'started', 'not started',
  'not attempted', 'enrolled', 'registered', 'assigned', 'withdrawn', 'cancelled', 'canceled', 'no show', 'expired', 'no',
]);

/** D7 status column: completed / passed / empty import; failed / incomplete / in progress are skipped. */
export function statusKind(input: string): StatusKind {
  const s = input.trim().toLowerCase().replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ');
  if (IMPORT_STATUSES.has(s)) return 'import';
  if (SKIP_STATUSES.has(s)) return 'not_completed';
  return 'unknown';
}

const EMAILISH = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function normEmail(input: string): string | null {
  const s = input.trim().replace(/^mailto:/i, '').toLowerCase();
  return EMAILISH.test(s) ? s : null;
}

/** A title or provider as typed, with runs of white space made single. */
export function cleanText(input: string): string {
  return input.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/** For the idempotency key only: case and spacing do not make a new course. */
export function normKeyText(input: string): string {
  return cleanText(input).toLowerCase();
}

/**
 * D4: the key that makes a row idempotent within one organisation and person:
 * provider, normalised course title and the completion day. Stored as the
 * completion's `activity_id` (a hash, so its length is fixed).
 */
export function activityKey(provider: string, course: string, day: string): string {
  const h = createHash('sha256').update(`${normKeyText(provider)}\u0000${normKeyText(course)}`).digest('hex').slice(0, 32);
  return `import:${h}:${day}`;
}

export interface ParsedRow {
  rowNo: number;
  email: string | null;
  employeeId: string | null;
  course: string;
  completedOn: string | null;
  hours: number;
  score: number | null;
  provider: string;
  certificateNumber: string | null;
  certificateExpiry: string | null;
  key: string | null;
  /** 'error' or 'skipped' when the row cannot be imported whoever it is for. */
  problem: { outcome: 'error' | 'skipped'; reason: string } | null;
}

export interface RowContext {
  dateFormat: DateFormat;
  defaultHours: number;
  sourceName: string;
  /** Today's India day, `YYYY-MM-DD`. */
  today: string;
  /** Whether the score column holds fractions (scoreColumnIsFraction). */
  scoreIsFraction: boolean;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Validate one row's cells (already picked under our keys). The first problem found is the reason. */
export function parseRow(rowNo: number, cells: Record<string, string>, ctx: RowContext): ParsedRow {
  const out: ParsedRow = {
    rowNo,
    email: null,
    employeeId: null,
    course: cleanText(cells.course ?? ''),
    completedOn: null,
    hours: ctx.defaultHours,
    score: null,
    provider: cleanText(cells.provider ?? '') || ctx.sourceName,
    certificateNumber: null,
    certificateExpiry: null,
    key: null,
    problem: null,
  };
  const fail = (reason: string): ParsedRow => ({ ...out, problem: { outcome: 'error', reason } });

  const rawEmail = (cells.email ?? '').trim();
  out.email = rawEmail ? normEmail(rawEmail) : null;
  out.employeeId = (cells.employee_id ?? '').trim().slice(0, 64) || null;
  if (rawEmail && !out.email && !out.employeeId) return fail('The email address is not valid.');
  if (!out.email && !out.employeeId) return fail('There is no email address or employee id.');

  const status = statusKind(cells.status ?? '');
  if (status === 'unknown') return fail(`The status "${(cells.status ?? '').slice(0, 40)}" is not one this import understands.`);

  if (!out.course) return fail('The course name is missing.');
  if (out.course.length > MAX_COURSE_CHARS) return fail(`The course name is longer than ${MAX_COURSE_CHARS} characters.`);
  if (out.provider.length > MAX_PROVIDER_CHARS) return fail(`The provider name is longer than ${MAX_PROVIDER_CHARS} characters.`);

  const rawDate = (cells.completed_on ?? '').trim();
  if (!rawDate) {
    if (status === 'not_completed') return { ...out, problem: { outcome: 'skipped', reason: 'Skipped: not completed.' } };
    return fail('The completion date is missing.');
  }
  const day = parseDay(rawDate, ctx.dateFormat);
  if (!day) return fail('The completion date could not be read.');
  out.completedOn = day;

  if (status === 'not_completed') return { ...out, problem: { outcome: 'skipped', reason: 'Skipped: not completed.' } };
  if (day > ctx.today) return fail('The completion date is in the future.');
  if (day < EARLIEST_DAY) return fail('The completion date is before 1990.');

  const hours = parseHours(cells.hours ?? '');
  if (hours !== null) {
    if (!Number.isFinite(hours)) return fail('The hours could not be read.');
    if (hours < 0 || hours > MAX_HOURS) return fail(`The hours must be between 0 and ${MAX_HOURS}.`);
    out.hours = round2(hours);
  }

  const score = parseScore(cells.score ?? '');
  if (score !== null) {
    if (!Number.isFinite(score)) return fail('The score could not be read.');
    const scaled = ctx.scoreIsFraction ? score * 100 : score;
    if (scaled < 0 || scaled > 100) return fail('The score must be between 0 and 100.');
    out.score = round2(scaled);
  }

  const cert = cleanText(cells.certificate_number ?? '');
  if (cert.length > MAX_CERTIFICATE_CHARS) return fail(`The certificate number is longer than ${MAX_CERTIFICATE_CHARS} characters.`);
  out.certificateNumber = cert || null;
  const rawExpiry = (cells.certificate_expiry ?? '').trim();
  if (rawExpiry) {
    const expiry = parseDay(rawExpiry, ctx.dateFormat);
    if (!expiry) return fail('The certificate expiry date could not be read.');
    out.certificateExpiry = expiry;
  }

  out.key = activityKey(out.provider, out.course, day);
  return out;
}
