/**
 * The calendar file (.ics, RFC 5545) attached to a session booking email.
 *
 * It MIRRORS `client/lib/ics.js`, the file the Add to calendar button saves,
 * and the two must stay in step on one thing above all: the event UID. A
 * learner who imports the emailed file and later presses Add to calendar
 * (or the other way round) gets the same entries updated, not a second copy,
 * only because both build `session-<public id>-<batch|s>-<date id|date>`.
 *
 * One VEVENT per date the person attends: their own batch on each date when
 * the session has batches, otherwise the session's single sitting. Times are
 * stored without a zone and shown as IST everywhere, so they are converted
 * from IST (UTC+05:30, no daylight saving) to UTC here.
 *
 * Pure functions, no I/O: the sessions service gathers the rows.
 */
import type { Sitting } from './session-schedule';

const IST_OFFSET_MINUTES = 330;
const PRODID = '-//Edstellar//Spectra LMS//EN';
const UID_DOMAIN = 'spectra-lms.edstellar.com';
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export interface IcsSession {
  id: number;
  public_id?: string | null;
  title: string;
  description?: string | null;
  trainer?: string | null;
  venue?: string | null;
  venue_url?: string | null;
  status: string;
}

export interface IcsDate {
  id: number;
  date: string;
  change: string | null;
}

export interface IcsEvent {
  uid: string;
  title: string;
  date: string;
  start: string | null;
  end: string | null;
  location: string;
  url: string | null;
  description: string;
  cancelled: boolean;
  sequence: number;
}

/** RFC 5545 TEXT escaping: backslash, semicolon, comma and newlines. */
export function escapeText(value: unknown): string {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

/** Fold a content line at 75 octets (UTF-8); continuation lines start with a space. */
export function foldLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const parts: string[] = [];
  let current = '';
  let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf8');
    const limit = parts.length === 0 ? 75 : 74; // the leading space counts on continuations
    if (bytes + n > limit) {
      parts.push(current);
      current = '';
      bytes = 0;
    }
    current += ch;
    bytes += n;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-12-03" + "10:00" (IST) -> "20261203T043000Z". */
export function istToUtcStamp(date: string, time: string): string {
  const [y, m, d] = String(date).slice(0, 10).split('-').map(Number);
  const [hh, mm] = String(time).split(':').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, hh || 0, mm || 0) - IST_OFFSET_MINUTES * 60000);
  return `${t.getUTCFullYear()}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}T${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}00Z`;
}

function utcStamp(now: Date): string {
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}

function nextDay(date: string): string {
  const [y, m, d] = String(date).slice(0, 10).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return `${t.getUTCFullYear()}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}`;
}

/**
 * The events one person attends.
 * `myBatchIds`: the person's batch on each date. `null` means every sitting
 * (a trainer). For a session with batches, an empty list means they are not
 * placed in one yet, so there is nothing a calendar could hold.
 */
export function sessionEvents(
  session: IcsSession,
  sittings: readonly Sitting[],
  schedule: readonly IcsDate[],
  myBatchIds: readonly number[] | null,
): IcsEvent[] {
  const batched = sittings.some((s) => s.batch_id != null);
  const venueUrl = typeof session.venue_url === 'string' ? session.venue_url.trim() : '';
  const link = /^https?:\/\//i.test(venueUrl) ? venueUrl : null;
  const location = venueUrl || (typeof session.venue === 'string' ? session.venue.trim() : '');
  const mine = new Set((myBatchIds ?? []).map(Number));
  const out: IcsEvent[] = [];

  for (const sitting of sittings) {
    if (sitting.status === 'pending') continue;
    if (myBatchIds !== null && batched && !mine.has(Number(sitting.batch_id))) continue;
    const batchName =
      sitting.batch_id != null && sitting.name && sitting.name !== session.title ? sitting.name : null;
    for (const date of sitting.dates.filter((d) => ISO.test(d))) {
      const change = schedule.find((d) => d.date === date);
      out.push({
        uid: `session-${session.public_id ?? session.id}-${sitting.batch_id ?? 's'}-${change?.id ?? date}@${UID_DOMAIN}`,
        title: batchName ? `${session.title} (${batchName})` : session.title,
        date,
        start: sitting.start_time || null,
        end: sitting.end_time || null,
        location,
        url: link,
        description: [
          session.description,
          session.trainer ? `Trainer: ${session.trainer}` : null,
          link ? `Join: ${link}` : null,
        ].filter(Boolean).join('\n'),
        cancelled: sitting.status === 'cancelled' || session.status === 'cancelled',
        // A moved date bumps the sequence so calendars replace the old time.
        sequence: change?.change ? 1 : 0,
      });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || String(a.start).localeCompare(String(b.start)));
}

/** The .ics text for a list of events. */
export function buildIcs(
  events: readonly IcsEvent[],
  { calendarName = 'Spectra LMS', now = new Date() }: { calendarName?: string; now?: Date } = {},
): string {
  const stamp = utcStamp(now);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${PRODID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(calendarName)}`,
  ];
  for (const ev of events) {
    lines.push('BEGIN:VEVENT', `UID:${ev.uid}`, `DTSTAMP:${stamp}`);
    if (ev.start) {
      lines.push(`DTSTART:${istToUtcStamp(ev.date, ev.start)}`);
      lines.push(`DTEND:${istToUtcStamp(ev.date, ev.end || ev.start)}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${ev.date.slice(0, 10).replace(/-/g, '')}`);
      lines.push(`DTEND;VALUE=DATE:${nextDay(ev.date)}`);
    }
    lines.push(`SUMMARY:${escapeText(ev.title)}`);
    if (ev.location) lines.push(`LOCATION:${escapeText(ev.location)}`);
    if (ev.description) lines.push(`DESCRIPTION:${escapeText(ev.description)}`);
    if (ev.url) lines.push(`URL:${ev.url}`);
    lines.push(`SEQUENCE:${ev.sequence || 0}`);
    lines.push(`STATUS:${ev.cancelled ? 'CANCELLED' : 'CONFIRMED'}`);
    if (ev.start && !ev.cancelled) {
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${escapeText(ev.title)}`, 'TRIGGER:-PT30M', 'END:VALARM');
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

/** A file name safe on every OS: "leadership-bootcamp.ics". */
export function icsFileName(title: string | null | undefined): string {
  const base = String(title || 'session').toLowerCase().normalize('NFKD')
    .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${base || 'session'}.ics`;
}

/** The MIME type a calendar attachment is sent with. */
export const ICS_CONTENT_TYPE = 'text/calendar; charset=utf-8; method=PUBLISH';
