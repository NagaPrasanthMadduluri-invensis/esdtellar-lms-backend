import {
  availabilityError,
  catalogueAction,
  displayDay,
  seatRefusal,
  seatsLeft,
  windowRefusal,
  windowState,
} from './course-availability';

describe('course availability', () => {
  describe('windowState', () => {
    it('is open with no dates', () => {
      expect(windowState({}, '2026-12-11')).toBe('open');
    });
    it('treats both ends as inclusive days', () => {
      const w = { availableFrom: '2026-12-10', availableUntil: '2026-12-12' };
      expect(windowState(w, '2026-12-09')).toBe('not_open_yet');
      expect(windowState(w, '2026-12-10')).toBe('open');
      expect(windowState(w, '2026-12-12')).toBe('open');
      expect(windowState(w, '2026-12-13')).toBe('closed');
    });
    it('handles one-sided windows', () => {
      expect(windowState({ availableFrom: '2027-01-01' }, '2026-12-11')).toBe('not_open_yet');
      expect(windowState({ availableUntil: '2026-01-01' }, '2026-12-11')).toBe('closed');
    });
  });

  describe('windowRefusal', () => {
    it('names the day in a readable message with a code', () => {
      expect(windowRefusal({ name: 'Excel', availableFrom: '2027-01-05' }, '2026-12-11')).toEqual({
        code: 'not_open_yet',
        message: '"Excel" opens for enrolment on 5 Jan 2027.',
      });
      expect(windowRefusal({ availableUntil: '2026-12-01' }, '2026-12-11')).toEqual({
        code: 'closed',
        message: 'Enrolment for This course closed on 1 Dec 2026.',
      });
      expect(windowRefusal({ availableFrom: '2026-12-01' }, '2026-12-11')).toBeNull();
    });
  });

  describe('seats', () => {
    it('seatsLeft is null without a limit and never negative', () => {
      expect(seatsLeft(null, 50)).toBeNull();
      expect(seatsLeft(3, 1)).toBe(2);
      expect(seatsLeft(3, 7)).toBe(0);
    });
    it('refuses only when the new learners do not fit', () => {
      expect(seatRefusal({ seatLimit: null }, 100, 5)).toBeNull();
      expect(seatRefusal({ seatLimit: 3 }, 2, 1)).toBeNull();
      expect(seatRefusal({ seatLimit: 3 }, 3, 0)).toBeNull();
      expect(seatRefusal({ seatLimit: 3, name: 'X' }, 3, 1)).toEqual({
        code: 'full',
        message: '"X" is full: all 3 seats are taken.',
      });
      expect(seatRefusal({ seatLimit: 3 }, 2, 2)).toEqual({
        code: 'full',
        message: 'This course has 1 seat left, not enough for 2 more learners.',
      });
    });
  });

  describe('availabilityError', () => {
    it('accepts an empty or ordered window and a positive limit', () => {
      expect(availabilityError({ availableFrom: null, availableUntil: null, seatLimit: null })).toBeNull();
      expect(availabilityError({ availableFrom: '2026-12-01', availableUntil: '2026-12-01', seatLimit: 1 })).toBeNull();
    });
    it('refuses an inverted window and a bad limit', () => {
      expect(availabilityError({ availableFrom: '2026-12-02', availableUntil: '2026-12-01', seatLimit: null }))
        .toMatch(/available_until/);
      expect(availabilityError({ availableFrom: null, availableUntil: null, seatLimit: 0 })).toMatch(/seat_limit/);
      expect(availabilityError({ availableFrom: null, availableUntil: null, seatLimit: 1.5 })).toMatch(/seat_limit/);
    });
  });

  it('catalogueAction picks one state, enrolled first', () => {
    const base = { isEnrolled: false, hasPendingRequest: false, requiresApproval: false, seatsLeft: null };
    expect(catalogueAction(base)).toBe('enrol');
    expect(catalogueAction({ ...base, requiresApproval: true })).toBe('request');
    expect(catalogueAction({ ...base, requiresApproval: true, seatsLeft: 0 })).toBe('full');
    expect(catalogueAction({ ...base, hasPendingRequest: true, seatsLeft: 0 })).toBe('requested');
    expect(catalogueAction({ ...base, isEnrolled: true, seatsLeft: 0 })).toBe('enrolled');
  });

  it('displayDay formats a calendar day', () => {
    expect(displayDay('2026-02-28')).toBe('28 Feb 2026');
  });
});
