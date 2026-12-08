import { displayStatus, learnerTiming } from './session-status.util';

describe('displayStatus', () => {
  const now = new Date('2026-06-15T12:00:00+05:30');

  it('a human decision outranks the clock', () => {
    expect(displayStatus({ status: 'completed', date: '2030-01-01', start_time: '09:00' }, now)).toBe('completed');
    expect(displayStatus({ status: 'cancelled', date: '2020-01-01', start_time: '09:00' }, now)).toBe('cancelled');
  });

  it('is "in_progress" once the start time has passed', () => {
    expect(displayStatus({ status: 'upcoming', date: '2026-06-15', start_time: '09:00' }, now)).toBe('in_progress');
    // past its day entirely, still not completed -> stays in_progress deliberately
    expect(displayStatus({ status: 'upcoming', date: '2026-06-01', start_time: '09:00' }, now)).toBe('in_progress');
  });

  it('is "upcoming" before the start time', () => {
    expect(displayStatus({ status: 'upcoming', date: '2026-06-15', start_time: '18:00' }, now)).toBe('upcoming');
    expect(displayStatus({ status: 'upcoming', date: '2026-07-01', start_time: '09:00' }, now)).toBe('upcoming');
  });

  it('falls back to "upcoming" when the schedule is missing or unparseable', () => {
    expect(displayStatus({ status: 'upcoming' }, now)).toBe('upcoming');
    expect(displayStatus({ status: 'upcoming', date: 'not-a-date', start_time: 'xx' }, now)).toBe('upcoming');
  });

  it('defaults a missing stored status to upcoming', () => {
    expect(displayStatus({ date: '2026-07-01', start_time: '09:00' }, now)).toBe('upcoming');
  });
});

describe('learnerTiming (learner audit 2026-12-02)', () => {
  // Session times are India time, so every clock here is too (+05:30).
  const at = (iso: string) => new Date(/[Z+]/.test(iso.slice(10)) ? iso : `${iso}+05:30`);
  const one = { status: 'upcoming', date: '2026-06-15', start_time: '10:00', end_time: '12:00' };

  it('is upcoming before the start, and Join opens 10 minutes early', () => {
    expect(learnerTiming(one, at('2026-06-15T09:40:00'))).toMatchObject({ timing: 'upcoming', joinable: false });
    expect(learnerTiming(one, at('2026-06-15T09:50:00'))).toMatchObject({ timing: 'upcoming', joinable: true });
    expect(learnerTiming(one, at('2026-06-15T09:40:00')).join_opens_at).toBe(at('2026-06-15T09:50:00').toISOString());
  });

  it('is live only while the sitting runs', () => {
    expect(learnerTiming(one, at('2026-06-15T11:00:00'))).toMatchObject({ timing: 'live', joinable: true });
  });

  it('is ended after the last end time, even before the trainer marks it', () => {
    expect(learnerTiming(one, at('2026-06-15T12:01:00'))).toMatchObject({ timing: 'ended', joinable: false });
    expect(displayStatus(one, at('2026-06-15T12:01:00'))).toBe('in_progress');
  });

  it('a multi-date session is upcoming between sittings and ended after the last', () => {
    const multi = { ...one, dates: ['2026-06-15', '2026-06-17'] };
    expect(learnerTiming(multi, at('2026-06-16T09:00:00')).timing).toBe('upcoming');
    expect(learnerTiming(multi, at('2026-06-17T11:00:00')).timing).toBe('live');
    expect(learnerTiming(multi, at('2026-06-17T13:00:00')).timing).toBe('ended');
  });

  it('a human decision outranks the clock', () => {
    expect(learnerTiming({ ...one, status: 'completed' }, at('2026-06-01T00:00:00')).timing).toBe('ended');
    expect(learnerTiming({ ...one, status: 'cancelled' }, at('2026-06-15T11:00:00')).timing).toBe('cancelled');
  });

  it('with no date it says upcoming and offers no join time', () => {
    expect(learnerTiming({ status: 'upcoming', date: null, start_time: null, end_time: null }, at('2026-06-15T11:00:00')))
      .toEqual({ timing: 'upcoming', join_opens_at: null, joinable: false });
  });
});

describe('session times are India time whatever the server zone', () => {
  it('a 09:45-10:07 sitting is ended at 16:33 IST (11:03 UTC) and Join opened at 09:35 IST', () => {
    const s = { status: 'upcoming', date: '2026-12-08', start_time: '09:45', end_time: '10:07' };
    expect(learnerTiming(s, new Date('2026-12-08T11:03:00Z')).timing).toBe('ended');
    const before = learnerTiming(s, new Date('2026-12-08T03:00:00Z')); // 08:30 IST
    expect(before.join_opens_at).toBe('2026-12-08T04:05:00.000Z'); // 09:35 IST
    expect(learnerTiming(s, new Date('2026-12-08T04:20:00Z')).timing).toBe('live'); // 09:50 IST
  });
});
