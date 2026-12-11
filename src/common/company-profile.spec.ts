import { isTimeZone, TIME_ZONES } from './company-profile';

describe('company profile time zones (0103)', () => {
  it('lists India under its current name, not the old one ICU prefers', () => {
    expect(TIME_ZONES).toContain('Asia/Kolkata');
    expect(TIME_ZONES).not.toContain('Asia/Calcutta');
  });

  it('accepts real zones, old names and UTC, and refuses anything else', () => {
    for (const z of ['Asia/Kolkata', 'Asia/Calcutta', 'America/Argentina/Buenos_Aires', 'UTC', 'Europe/London']) expect(isTimeZone(z)).toBe(true);
    for (const z of ['Mars/Olympus', 'Asia', '', 'Asia/Kolkata; DROP', 42, null]) expect(isTimeZone(z)).toBe(false);
  });
});
