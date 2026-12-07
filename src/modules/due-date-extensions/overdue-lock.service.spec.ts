import { ForbiddenException } from '@nestjs/common';

import { extensionSummary } from '@/common/due-date-extensions';

import { OverdueLockService, summarize } from './overdue-lock.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as any;

function make(state: any, requests: any[] = []) {
  const repo = {
    lockState: jest.fn().mockResolvedValue(state),
    requestsForAssignment: jest.fn().mockResolvedValue(requests),
  } as any;
  return { svc: new OverdueLockService(repo), repo };
}

const row = (id: number, status: string) => ({
  id,
  status,
  reason: 'I was on leave for two weeks',
  created_at: `2026-12-0${id}T09:00:00Z`,
  decided_at: status === 'pending' ? null : '2026-12-05T09:00:00Z',
  new_due_date: status === 'approved' ? '2026-12-20' : null,
  decision_note: null,
});

describe('OverdueLockService.assertNotLocked', () => {
  it('403s a locked course with the stable code and the due date in words', async () => {
    const { svc } = make({ assignment_id: 1, stored_due_date: '2026-12-01', locked: true, today: '2026-12-07' });
    const err = await svc.assertNotLocked(scope, 5, 9).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toEqual({
      message:
        'This course passed its due date on 1 December 2026. Ask for more time from the course page to continue.',
      code: 'COURSE_LOCKED_OVERDUE',
    });
  });

  it('lets an unlocked course through (future date, no stored date or completed all read locked=false)', async () => {
    const { svc } = make({ assignment_id: 1, stored_due_date: null, locked: false, today: '2026-12-07' });
    await expect(svc.assertNotLocked(scope, 5, 9)).resolves.toBeUndefined();
  });

  it('lets through when there is no assignment (an admin preview)', async () => {
    const { svc } = make(null);
    await expect(svc.assertNotLocked(scope, 5, 9)).resolves.toBeUndefined();
  });
});

describe('OverdueLockService.detailFor', () => {
  it('reports a locked course with nothing asked as requestable', async () => {
    const { svc } = make({ assignment_id: 1, stored_due_date: '2026-12-01', locked: true, today: 'x' });
    const d = await svc.detailFor(scope, 5, 9);
    expect(d.locked).toBe(true);
    expect(d.storedDueDate).toBe('2026-12-01');
    expect(d.extension).toMatchObject({ limit: 2, requestsUsed: 0, requestsLeft: 2, canRequest: true });
  });

  it('is unlocked with an empty history when there is no assignment', async () => {
    const { svc, repo } = make(null);
    const d = await svc.detailFor(scope, 5, 9);
    expect(d).toMatchObject({ locked: false, storedDueDate: null });
    expect(d.extension.canRequest).toBe(false);
    expect(repo.requestsForAssignment).not.toHaveBeenCalled();
  });
});

describe('summarize', () => {
  it('cannot request while one is pending', () => {
    const s = summarize(true, [row(2, 'pending'), row(1, 'declined')]);
    expect(s).toMatchObject({ requestsUsed: 2, requestsLeft: 0, pending: true, latestStatus: 'pending', canRequest: false });
    expect(s.requests[0]).toMatchObject({ id: 2, status: 'pending', decidedAt: null });
  });

  it('can request again after one decline, with one left', () => {
    const s = summarize(true, [row(1, 'declined')]);
    expect(s).toMatchObject({ requestsLeft: 1, pending: false, latestStatus: 'declined', canRequest: true });
  });

  it('is exhausted after two decided requests', () => {
    const s = summarize(true, [row(2, 'declined'), row(1, 'approved')]);
    expect(s).toMatchObject({ requestsLeft: 0, canRequest: false });
    expect(s.requests[1].newDueDate).toBe('2026-12-20');
  });

  it('never allows a request on an unlocked course', () => {
    expect(summarize(false, []).canRequest).toBe(false);
  });
});

describe('extensionSummary', () => {
  it('floors left at zero and ignores an unknown latest status', () => {
    expect(extensionSummary({ locked: true, used: 5, pending: false, latestStatus: 'weird' })).toMatchObject({
      requestsLeft: 0,
      latestStatus: null,
      canRequest: false,
    });
  });
});
