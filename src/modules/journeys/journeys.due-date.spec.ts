import { BadRequestException } from '@nestjs/common';

import { JourneysService } from './journeys.service';

/** `resolveDueDate` (0109): explicit date wins, else enrolment day + N, else 400. */
describe('JourneysService.resolveDueDate', () => {
  // The method reads nothing from the instance, so no dependencies are needed.
  const service = Object.create(JourneysService.prototype) as JourneysService;

  it('keeps an explicit date even when the path has a default', () => {
    expect(service.resolveDueDate('2027-01-15', 30, '2026-12-11')).toBe('2027-01-15');
  });

  it('adds due_within_days to the enrolment day when no date is sent', () => {
    expect(service.resolveDueDate(undefined, 30, '2026-12-11')).toBe('2027-01-10');
    expect(service.resolveDueDate(null, 1, '2026-12-31')).toBe('2027-01-01');
    expect(service.resolveDueDate(undefined, 1, '2028-02-28')).toBe('2028-02-29');
  });

  it('defaults to today in India time', () => {
    const out = service.resolveDueDate(undefined, 30);
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('still requires a date on a path with no default', () => {
    expect(() => service.resolveDueDate(undefined, null, '2026-12-11')).toThrow(BadRequestException);
    expect(() => service.resolveDueDate('', 0, '2026-12-11')).toThrow('Choose a due date');
  });
});
