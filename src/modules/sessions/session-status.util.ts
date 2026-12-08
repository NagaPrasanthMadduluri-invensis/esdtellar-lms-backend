/**
 * The status a session is *shown* with, as opposed to the one stored.
 *
 * `sessions.status` records only what a human decided: it is created
 * `upcoming`, an admin cancels it, and an admin marks it completed. "In
 * progress" is not a decision anyone makes — it is simply what is true once the
 * clock passes the scheduled start — so it is derived on read rather than
 * stored. That way there is no scheduler to run, nothing to drift if the
 * process is down at the moment a session begins, and no fifth value in the
 * column for the admin form to have to round-trip.
 *
 * A session whose end time has passed without being marked completed keeps
 * reading `in_progress`, deliberately: completion is the admin's to trigger
 * (it is what credits attendance, hours and completion metrics), so the state
 * should keep saying it is outstanding rather than quietly close itself.
 */
export type SessionDisplayStatus =
  | 'upcoming'
  | 'in_progress'
  | 'completed'
  | 'cancelled';

export interface SchedulableSession {
  status?: string | null;
  date?: string | null;
  start_time?: string | null;
}

/**
 * Session clock times are India time (UTC+05:30, no daylight saving), the
 * zone admins type them in and the .ics invite already uses (session-ics.ts).
 * Owner, 2026-12-08: reading them in the SERVER's zone made production (UTC)
 * open Join 5h30 late and keep a finished session "upcoming" on Home.
 */
export const SESSION_UTC_OFFSET_MINUTES = 330;

/**
 * `date` is `YYYY-MM-DD` and `start_time` is `HH:MM` (or `HH:MM:SS`), both
 * India time, so the instant is the same whatever zone the process runs in.
 */
function startsAt(date: string, startTime: string): Date | null {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = startTime.split(':').map(Number);
  if (!year || !month || !day || Number.isNaN(hour) || Number.isNaN(minute)) {
    return null;
  }
  const at = new Date(
    Date.UTC(year, month - 1, day, hour, minute, 0, 0) - SESSION_UTC_OFFSET_MINUTES * 60_000,
  );
  return Number.isNaN(at.getTime()) ? null : at;
}

export function displayStatus(
  session: SchedulableSession,
  now: Date = new Date(),
): SessionDisplayStatus {
  const stored = session.status ?? 'upcoming';

  // A decision already made outranks the clock.
  if (stored === 'completed' || stored === 'cancelled') return stored;

  const start =
    session.date && session.start_time
      ? startsAt(session.date, session.start_time)
      : null;

  // Unparseable schedule: report what is stored rather than guess a state.
  if (!start) return 'upcoming';

  return now >= start ? 'in_progress' : 'upcoming';
}

/**
 * Where a session stands in TIME for the learner, separate from
 * `displayStatus`.
 *
 * `displayStatus` keeps an unmarked session "in progress" after it ends, on
 * purpose: that tells the admin attendance is still owed. A learner has no
 * such job. To them a sitting that finished yesterday is over, and listing it
 * under Upcoming with "Add to calendar" (while the Upcoming tile said 0) was
 * the screen-that-lies the learner audit found. So the learner lists read this
 * instead, and the admin's status is untouched.
 *
 *  - `cancelled`: the admin cancelled it.
 *  - `ended`: the last date's end time has passed, or the admin marked it
 *    completed.
 *  - `live`: now is between the start and end time on one of its dates.
 *  - `upcoming`: otherwise.
 *
 * `join_opens_at` is 10 minutes before the next (or current) sitting starts:
 * the Join button is offered from then until that sitting ends.
 */
export type LearnerTiming = 'upcoming' | 'live' | 'ended' | 'cancelled';

export const JOIN_EARLY_MINUTES = 10;

export interface TimedSession extends SchedulableSession {
  end_time?: string | null;
  /** Every date the session runs (YYYY-MM-DD); falls back to `date`. */
  dates?: string[] | null;
}

export function learnerTiming(
  session: TimedSession,
  now: Date = new Date(),
): { timing: LearnerTiming; join_opens_at: string | null; joinable: boolean } {
  const stored = session.status ?? 'upcoming';
  if (stored === 'cancelled') {
    return { timing: 'cancelled', join_opens_at: null, joinable: false };
  }

  const dates = [...new Set((session.dates?.length ? session.dates : [session.date]).filter(
    (d): d is string => !!d,
  ))].sort();
  const startT = session.start_time || '00:00';
  const endT = session.end_time || '23:59';

  const sittings = dates
    .map((d) => ({ start: startsAt(d, startT), end: startsAt(d, endT) }))
    .filter((s): s is { start: Date; end: Date } => !!s.start && !!s.end);

  if (stored === 'completed') {
    return { timing: 'ended', join_opens_at: null, joinable: false };
  }
  // No usable schedule: say nothing about time rather than guess.
  if (!sittings.length) {
    return { timing: 'upcoming', join_opens_at: null, joinable: false };
  }

  const next = sittings.find((s) => now < s.end);
  if (!next) return { timing: 'ended', join_opens_at: null, joinable: false };

  const opens = new Date(next.start.getTime() - JOIN_EARLY_MINUTES * 60_000);
  return {
    timing: now >= next.start ? 'live' : 'upcoming',
    join_opens_at: opens.toISOString(),
    joinable: now >= opens,
  };
}
