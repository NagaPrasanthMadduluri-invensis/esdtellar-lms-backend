import type { Sitting } from './session-schedule';
import { buildIcs, escapeText, foldLine, icsFileName, istToUtcStamp, sessionEvents } from './session-ics';

const NOW = new Date(Date.UTC(2026, 11, 1, 9, 0, 0));
const unfold = (text: string) => text.replace(/\r\n /g, '');

function sitting(over: Partial<Sitting>): Sitting {
  return {
    batch_id: null, batch_no: null, name: 'S', label: null, start_date: null, end_date: null,
    dates: [], start_time: '10:00', end_time: '12:30', capacity: 10, registered: 0, available: 10,
    is_full: false, waitlist: 0, status: 'scheduled', trainer_name: null, total_minutes: null,
    session_date_id: null, ...over,
  };
}

describe('session-ics', () => {
  it('converts IST to UTC, rolling back a day before 05:30', () => {
    expect(istToUtcStamp('2026-12-03', '10:00')).toBe('20261203T043000Z');
    expect(istToUtcStamp('2026-12-03', '02:00')).toBe('20261202T203000Z');
  });

  it('escapes reserved characters and folds at 75 octets without splitting a character', () => {
    expect(escapeText('a;b,c\\d\ne')).toBe('a\\;b\\,c\\\\d\\ne');
    const line = 'DESCRIPTION:' + 'é'.repeat(80);
    const folded = foldLine(line);
    for (const part of folded.split('\r\n')) expect(Buffer.byteLength(part, 'utf8')).toBeLessThanOrEqual(75);
    expect(folded.replace(/\r\n /g, '')).toBe(line);
  });

  const session = {
    id: 7, public_id: 'abc', title: 'Negotiation, the basics', description: 'Bring a case',
    trainer: 'Ravi M.', venue_url: 'https://meet.example.test/neg', status: 'upcoming',
  };

  it('makes one event per date of an unbatched session, with the UID the client uses', () => {
    const evs = sessionEvents(session, [sitting({ name: session.title, dates: ['2026-12-03'] })], [{ id: 41, date: '2026-12-03', change: null }], []);
    expect(evs).toHaveLength(1);
    expect(evs[0].uid).toBe('session-abc-s-41@spectra-lms.edstellar.com');
    expect(evs[0].description).toContain('Join: https://meet.example.test/neg');
  });

  const batched = [
    sitting({ batch_id: 1, name: 'Batch 1 · Morning', dates: ['2026-12-08'], start_time: '09:00', end_time: '11:00' }),
    sitting({ batch_id: 2, name: 'Batch 2 · Afternoon', dates: ['2026-12-08'], start_time: '14:00', end_time: '16:00' }),
    sitting({ batch_id: 3, name: 'Batch 2 · Afternoon', dates: ['2026-12-09'], start_time: '14:00', end_time: '16:00' }),
  ];
  const schedule = [{ id: 11, date: '2026-12-08', change: null }, { id: 12, date: '2026-12-09', change: 'postponed' }];

  it('gives a learner only their own batch on each date, and bumps the sequence of a moved date', () => {
    const evs = sessionEvents({ ...session, venue_url: 'Room 4' }, batched, schedule, [2, 3]);
    expect(evs.map((e) => [e.date, e.start])).toEqual([['2026-12-08', '14:00'], ['2026-12-09', '14:00']]);
    expect(evs[0].title).toBe('Negotiation, the basics (Batch 2 · Afternoon)');
    expect(evs[0].url).toBeNull();
    expect(evs[1].sequence).toBe(1);
  });

  it('gives nothing to a learner not yet placed in a batch, and everything to a trainer (null)', () => {
    expect(sessionEvents(session, batched, schedule, [])).toEqual([]);
    expect(sessionEvents(session, batched, schedule, null)).toHaveLength(3);
  });

  it('skips a pending sitting and marks a cancelled session CANCELLED', () => {
    expect(sessionEvents(session, [sitting({ status: 'pending', dates: [] })], [], [])).toEqual([]);
    const [ev] = sessionEvents({ ...session, status: 'cancelled' }, [sitting({ dates: ['2026-12-03'] })], [], []);
    expect(ev.cancelled).toBe(true);
  });

  it('writes a valid calendar: CRLF, UTC times, a 30-minute reminder', () => {
    const text = buildIcs(sessionEvents(session, [sitting({ dates: ['2026-12-03'] })], [], []), { calendarName: 'Negotiation', now: NOW });
    expect(text.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(text).not.toMatch(/[^\r]\n/);
    const flat = unfold(text);
    expect(flat).toContain('DTSTART:20261203T043000Z');
    expect(flat).toContain('DTEND:20261203T070000Z');
    expect(flat).toContain('SUMMARY:Negotiation\\, the basics');
    expect(flat).toContain('TRIGGER:-PT30M');
  });

  it('makes a safe file name', () => {
    expect(icsFileName('Leadership Bootcamp: Batch 1 / Día 2')).toBe('leadership-bootcamp-batch-1-dia-2.ics');
    expect(icsFileName('')).toBe('session.ics');
  });
});
