/**
 * Due-date lock and "ask for more time" — the rules both sides share.
 *
 * A course whose stored due date has passed, and which is not finished, is
 * read-only for the learner. The only way back in is an Admin giving that
 * learner a new due date, which the learner asks for with a written reason.
 * Mirrored in `client/lib/due-date-extensions.js`.
 *
 * The numbers live here once: the DTO bounds, the service's refusals and the
 * client's counter all read the same constants, so a limit cannot be changed
 * in one place and quietly stay the old value in another.
 */

/** Requests per assignment, ever. Pending, approved and declined all count. */
export const EXTENSION_REQUEST_LIMIT = 2;

export const EXTENSION_REASON_MIN = 10;
export const EXTENSION_REASON_MAX = 500;
export const EXTENSION_NOTE_MAX = 500;

export const EXTENSION_STATUSES = ['pending', 'approved', 'declined'] as const;
export type ExtensionStatus = (typeof EXTENSION_STATUSES)[number];

/** Stable machine codes. The client branches on these, never on the message. */
export const EXTENSION_CODES = {
  locked: 'COURSE_LOCKED_OVERDUE',
  notLocked: 'COURSE_NOT_LOCKED',
  alreadyPending: 'EXTENSION_ALREADY_PENDING',
  limitReached: 'EXTENSION_LIMIT_REACHED',
  alreadyDecided: 'EXTENSION_ALREADY_DECIDED',
  dateNotInFuture: 'DUE_DATE_NOT_IN_FUTURE',
} as const;

/** What every learner payload carries about a course's extension requests. */
export interface ExtensionSummary {
  limit: number;
  requestsUsed: number;
  requestsLeft: number;
  pending: boolean;
  latestStatus: ExtensionStatus | null;
  /** locked, nothing pending, and a request left to make. */
  canRequest: boolean;
}

export function extensionSummary(input: {
  locked: boolean;
  used: number;
  pending: boolean;
  latestStatus: string | null;
}): ExtensionSummary {
  const used = Math.max(0, Number(input.used) || 0);
  const left = Math.max(0, EXTENSION_REQUEST_LIMIT - used);
  const latest = (EXTENSION_STATUSES as readonly string[]).includes(input.latestStatus ?? '')
    ? (input.latestStatus as ExtensionStatus)
    : null;
  return {
    limit: EXTENSION_REQUEST_LIMIT,
    requestsUsed: used,
    requestsLeft: left,
    pending: input.pending,
    latestStatus: latest,
    canRequest: input.locked && !input.pending && left > 0,
  };
}

/** `YYYY-MM-DD` that is a real calendar date (rejects 2026-02-30 and 2026-13-01). */
export function isRealIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** "7 December 2026", the way every learner-facing message writes a day. */
export function longDate(isoDay: string): string {
  return new Date(`${isoDay.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
