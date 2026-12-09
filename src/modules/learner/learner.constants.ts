import { localDay } from '@/tz';
/**
 * Fixed reference period.
 *
 * The learner analytics pages are pinned to June 2026 because that is where the
 * seed data lives — a live `new Date()` renders empty charts. Carried over from
 * the legacy handlers verbatim. Change here only, and only when the data stops
 * being seed data.
 */
import { today } from '@/modules/learning-hours/periods';

export { thisMonth, lastMonth, today, weeks } from '@/modules/learning-hours/periods';

// MONTHLY_GOAL_HOURS moved: the monthly goal is the organisation yearly goal / 12 (common/hours-goal.ts, 0099).
/**
 * Owner, 2026-12-08: every due date comes from L&D and is STORED on the
 * assignment; nothing computes one for display. 44 days survives in two
 * places only:
 *  - SELF_ENROL_DUE_DAYS: the date a Self-enrolment stores (the learner's own
 *    pick still gets a deadline, owner correction);
 *  - DUE_DAYS: the OLD early-bonus window, kept for completions before
 *    EARLY_BONUS_STORED_FROM so points already earned never move.
 */
export const DUE_DAYS = 44;
export const SELF_ENROL_DUE_DAYS = 44;
/** From this India day on, "finished early" means on or before the stored due date. */
export const EARLY_BONUS_STORED_FROM = '2026-12-09';

/**
 * Was a course finished early? `doneDay` YYYY-MM-DD (India). Before the cutover:
 * the old assigned + DUE_DAYS window. From it: on or before the stored due date;
 * no stored date, no early bonus.
 */
export function finishedEarly(doneDay: string, assignedAt: string, storedDue: string | null | undefined): boolean {
  if (doneDay < EARLY_BONUS_STORED_FROM) return doneDay <= addDays(assignedAt, DUE_DAYS);
  const due = (storedDue || '').slice(0, 10);
  return !!due && doneDay <= due;
}

/** The last day that still pays the early bonus for a course not yet done: the stored due date, or null. */
export function earlyBonusBy(storedDue: string | null | undefined): string | null {
  return (storedDue || '').slice(0, 10) || null;
}



/**
 * Delivery mode, derived from what a course actually contains.
 *
 * SCORM wins when present because it is the most specific thing a course can
 * hold; otherwise video, then documents, then anything else. Colours are NOT
 * returned — the client picks them from the brand ramp (TASTE §10.4), which is
 * why the old hex values here were both wrong and off-palette.
 */
export function modeOf(contentTypes: string[]): string {
  const types = new Set(contentTypes.map((t) => (t || '').toLowerCase()));
  // A session training is checked first: it is the one content type the learner
  // does not work through on their own, so it should never be described as
  // self-paced even if the admin later adds material alongside it.
  if (types.has('session')) return 'Instructor-led session';
  if (types.has('scorm')) return 'eLearning / SCORM';
  if (types.has('video')) return 'Video / Self-paced';
  if (types.has('pdf')) return 'Reading / Documents';
  if (types.has('quiz')) return 'Assessment';
  return 'Other';
}

/** The dominant content type for a course card, from the same source. */
export function contentTypeOf(contentTypes: string[]): string {
  const types = new Set(contentTypes.map((t) => (t || '').toLowerCase()));
  if (types.has('session')) return 'SESSION';
  if (types.has('scorm')) return 'SCORM';
  if (types.has('video')) return 'VIDEO';
  if (types.has('pdf')) return 'PDF';
  if (types.has('quiz')) return 'QUIZ';
  return 'MIXED';
}

/** Legacy synthetic metadata — retained only for the MODE_ORDER listing. */
export const COURSE_MODE: Record<number, { mode: string; color: string }> = {
  1: { mode: 'eLearning / SCORM', color: '#f59e0b' },
  2: { mode: 'Video / Self-paced', color: '#10b981' },
  3: { mode: 'VILT – Virtual Live', color: '#6366f1' },
  4: { mode: 'ILT – In-Person', color: '#374151' },
};

export const MODE_ORDER = [
  'ILT – In-Person',
  'VILT – Virtual Live',
  'Webinar',
  'eLearning / SCORM',
  'Video / Self-paced',
];

export const SKILL_MAP: [string, string][] = [
  ['project management', 'Project Mgmt'],
  ['agile', 'Agile'],
  ['scrum', 'Scrum'],
  ['ai for', 'AI'],
  ['banking', 'Finance'],
  ['leadership', 'Leadership'],
  ['communication', 'Communication'],
];

export const AVATAR_COLORS = [
  '#10b981', '#3b82f6', '#f59e0b', '#8b5cf6',
  '#ec4899', '#06b6d4', '#f97316', '#6366f1',
];

/* ── Shared helpers ── */

export { parseScormDuration } from '@/common/scorm-duration.util';

/**
 * Parses a timestamp as it arrives from the database.
 *
 * Postgres renders `timestamptz` as `2026-08-17 12:34:56.789+00` — a space
 * separator and a *two-digit* UTC offset. That offset is not valid ISO 8601, so
 * rewriting the space to a `T` puts V8 into strict ISO mode and yields an
 * Invalid Date. Left alone, V8's non-ISO parser reads the string correctly.
 *
 * SQLite stored `2026-08-17 12:34:56` with no offset at all, where the `T`
 * rewrite was what made it parse — hence the swap this replaces. Plain
 * `YYYY-MM-DD` values (see `addDays`) parse correctly here too.
 */
export function parseTimestamp(iso: string): Date {
  return new Date(iso);
}

/**
 * "Today", "Yesterday", "3 days ago"... counted in CALENDAR DAYS on the
 * server's clock. It used to subtract the exact timestamp from `today()` read
 * as UTC midnight, so anything done earlier today was a fraction of a day in
 * the FUTURE and floored to "-1 days ago" (seen on Home's Recent activity).
 * Both sides are now reduced to a local calendar day first; a future-dated
 * row (clock skew) reads as "Today", never a negative count.
 */
export function relativeTime(iso: string | null): string {
  if (!iso) return '';
  const at = parseTimestamp(iso);
  if (Number.isNaN(at.getTime())) return '';
  const [y, m, d] = today().split('-').map(Number);
  const diff = Math.round(
    (Date.UTC(y, m - 1, d) - Date.UTC(at.getFullYear(), at.getMonth(), at.getDate())) / 86_400_000,
  );
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return `${diff} days ago`;
  if (diff < 30) {
    const w = Math.floor(diff / 7);
    return `${w} week${w > 1 ? 's' : ''} ago`;
  }
  const mo = Math.floor(diff / 30);
  return `${mo} month${mo > 1 ? 's' : ''} ago`;
}

export function formatDate(iso: string | null): string {
  if (!iso) return '';
  return parseTimestamp(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function addDays(iso: string, days: number): string {
  const d = parseTimestamp(iso);
  d.setDate(d.getDate() + days);
  return localDay(d);
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function minutesToHours(minutes: number): number {
  return round1(Number(minutes) / 60);
}

export function skillTags(names: string[]): string[] {
  const tags = new Set<string>();
  for (const name of names) {
    const lower = (name || '').toLowerCase();
    for (const [key, tag] of SKILL_MAP) if (lower.includes(key)) tags.add(tag);
  }
  return [...tags];
}

export function initialsOf(first: string, last: string): string {
  return `${(first || '')[0] ?? ''}${(last || '')[0] ?? ''}`.toUpperCase();
}

export function avatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) & 0xffff;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}
