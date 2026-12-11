/**
 * Course availability (0112, specs/course-availability.md): the enrolment
 * window, the seat limit, and the refusal every enrolment path gives.
 *
 * One definition, because five paths ask the same question — self-enrol,
 * request approval, single assign, bulk assign and learning-path assign — and
 * the catalogue shows the answer before the learner presses anything. A path
 * that worded "full" differently from the catalogue would be a second
 * definition of full.
 *
 * Pure: no database, no clock. Callers pass today's India day (`localDay()`)
 * and the counts they read.
 */

/** The machine codes of a 409 refusal. The v2 UI switches on these. */
export const AVAILABILITY_CODES = ['not_open_yet', 'closed', 'full'] as const;
export type AvailabilityCode = (typeof AVAILABILITY_CODES)[number];

export interface AvailabilityRefusal {
  code: AvailabilityCode;
  message: string;
}

export interface CourseWindow {
  availableFrom?: string | null;
  availableUntil?: string | null;
}

/**
 * First key of the transaction advisory lock that serialises seat counting on
 * a course (`pg_advisory_xact_lock(SEAT_LOCK_NAMESPACE, course_id)`). Every
 * path that can take a seat takes this lock first, so two writers can never
 * both take the last seat. A constant, never input.
 */
export const SEAT_LOCK_NAMESPACE = 1120;

/** Largest seat limit a course may carry — a typo guard, not a product rule. */
export const SEAT_LIMIT_MAX = 100_000;

/** `2026-12-11` → `11 Dec 2026`, for messages a person reads. */
export function displayDay(day: string): string {
  const [y, m, d] = day.slice(0, 10).split('-').map(Number);
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1];
  return `${d} ${month} ${y}`;
}

/** Where today falls against the window. Both ends inclusive. */
export function windowState(course: CourseWindow, today: string): 'open' | 'not_open_yet' | 'closed' {
  const from = course.availableFrom ? course.availableFrom.slice(0, 10) : null;
  const until = course.availableUntil ? course.availableUntil.slice(0, 10) : null;
  if (from && today < from) return 'not_open_yet';
  if (until && today > until) return 'closed';
  return 'open';
}

/** Null when the window is open today; otherwise the refusal to answer with. */
export function windowRefusal(
  course: CourseWindow & { name?: string | null },
  today: string,
): AvailabilityRefusal | null {
  const state = windowState(course, today);
  const subject = course.name ? `"${course.name}"` : 'This course';
  if (state === 'not_open_yet') {
    return {
      code: 'not_open_yet',
      message: `${subject} opens for enrolment on ${displayDay(course.availableFrom as string)}.`,
    };
  }
  if (state === 'closed') {
    return {
      code: 'closed',
      message: `Enrolment for ${subject} closed on ${displayDay(course.availableUntil as string)}.`,
    };
  }
  return null;
}

/** Seats left, or null when the course has no limit. Never negative. */
export function seatsLeft(seatLimit: number | null | undefined, taken: number): number | null {
  if (seatLimit === null || seatLimit === undefined) return null;
  return Math.max(0, Number(seatLimit) - Number(taken));
}

/**
 * Null when `adding` new learners fit; otherwise the `full` refusal. `taken`
 * counts every assignment in the org, completed learners included — a
 * completion does not free a seat (plan decision 2026-12-11).
 */
export function seatRefusal(
  course: { seatLimit?: number | null; name?: string | null },
  taken: number,
  adding: number,
): AvailabilityRefusal | null {
  const left = seatsLeft(course.seatLimit, taken);
  if (left === null || adding <= 0 || adding <= left) return null;
  const subject = course.name ? `"${course.name}"` : 'This course';
  if (left === 0) {
    return { code: 'full', message: `${subject} is full: all ${course.seatLimit} seats are taken.` };
  }
  return {
    code: 'full',
    message:
      `${subject} has ${left} seat${left === 1 ? '' : 's'} left, `
      + `not enough for ${adding} more learner${adding === 1 ? '' : 's'}.`,
  };
}

/**
 * Validates the four fields as they will be stored (after "omitted keeps the
 * stored value"). Returns a message for a 422, or null.
 */
export function availabilityError(next: {
  availableFrom: string | null;
  availableUntil: string | null;
  seatLimit: number | null;
}): string | null {
  if (next.availableFrom && next.availableUntil && next.availableUntil < next.availableFrom) {
    return 'available_until must be on or after available_from';
  }
  if (next.seatLimit !== null && (!Number.isInteger(next.seatLimit) || next.seatLimit < 1 || next.seatLimit > SEAT_LIMIT_MAX)) {
    return `seat_limit must be a whole number from 1 to ${SEAT_LIMIT_MAX}, or null for no limit`;
  }
  return null;
}

/**
 * What the catalogue card offers a learner, derived once on the server so the
 * button and the write cannot disagree.
 *
 *   enrolled  — already theirs
 *   requested — a pending request is waiting for an admin
 *   full      — no seat left (they cannot join or ask)
 *   request   — the course needs approval: "Request access"
 *   enrol     — "Add to my learning"
 */
export type CatalogueAction = 'enrolled' | 'requested' | 'full' | 'request' | 'enrol';

export function catalogueAction(input: {
  isEnrolled: boolean;
  hasPendingRequest: boolean;
  requiresApproval: boolean;
  seatsLeft: number | null;
}): CatalogueAction {
  if (input.isEnrolled) return 'enrolled';
  if (input.hasPendingRequest) return 'requested';
  if (input.seatsLeft !== null && input.seatsLeft <= 0) return 'full';
  return input.requiresApproval ? 'request' : 'enrol';
}
