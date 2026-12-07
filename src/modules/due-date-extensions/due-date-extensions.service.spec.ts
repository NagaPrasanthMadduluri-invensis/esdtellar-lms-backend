import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';

import { DueDateExtensionsService } from './due-date-extensions.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
const learner = { userId: 5, firstName: 'Asha', lastName: 'Rao', organizationId: 7 } as any;
const admin = { userId: 2, firstName: 'Lee', lastName: 'Admin', organizationId: 7 } as any;

function deps(over: { state?: any; create?: any; decision?: any; approve?: boolean; decline?: boolean } = {}) {
  const repository = {
    createRequest: jest.fn().mockResolvedValue(over.create ?? { kind: 'created', id: 11 }),
    findForDecision: jest.fn().mockResolvedValue(
      'decision' in over
        ? over.decision
        : {
            id: 11, status: 'pending', assignment_id: 3, user_id: 5, course_id: 9,
            course_name: 'Fire Safety', course_public_id: 'uuid-9',
            learner_first_name: 'Asha', learner_last_name: 'Rao',
            current_due_date: '2026-12-01', today: '2026-12-07',
          },
    ),
    approve: jest.fn().mockResolvedValue(over.approve ?? true),
    decline: jest.fn().mockResolvedValue(over.decline ?? true),
    findAdminRow: jest.fn().mockResolvedValue({ id: 11 }),
    listForAdmin: jest.fn().mockResolvedValue([]),
    statusCounts: jest.fn().mockResolvedValue({ pending: 1, approved: 2, declined: 0 }),
  };
  const lock = {
    lockState: jest.fn().mockResolvedValue(
      'state' in over ? over.state : { assignment_id: 3, stored_due_date: '2026-12-01', locked: true, today: '2026-12-07' },
    ),
    detailFor: jest.fn().mockResolvedValue({ locked: true, storedDueDate: '2026-12-01', extension: { pending: true } }),
  };
  const notifications = {
    notify: jest.fn().mockResolvedValue(undefined),
    adminsWithPermission: jest.fn().mockResolvedValue([2, 3]),
  };
  const activity = { record: jest.fn().mockResolvedValue(undefined) };
  const svc = new DueDateExtensionsService(repository as any, lock as any, notifications as any, activity as any);
  return { svc, repository, lock, notifications, activity };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('DueDateExtensionsService.request', () => {
  it('404 when the course is not assigned to the learner', async () => {
    const { svc } = deps({ state: null });
    await expect(svc.request(scope, learner, 9, 'I was on leave for two weeks')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('422 COURSE_NOT_LOCKED when the course is not locked', async () => {
    const { svc } = deps({ state: { assignment_id: 3, stored_due_date: null, locked: false } });
    await expect(svc.request(scope, learner, 9, 'I was on leave for two weeks')).rejects.toMatchObject({
      response: { code: 'COURSE_NOT_LOCKED' },
    });
  });

  it('409 EXTENSION_ALREADY_PENDING and 422 EXTENSION_LIMIT_REACHED from the repository result', async () => {
    await expect(deps({ create: { kind: 'pending' } }).svc.request(scope, learner, 9, 'reason here!')).rejects.toMatchObject({
      status: 409, response: { code: 'EXTENSION_ALREADY_PENDING' },
    });
    await expect(deps({ create: { kind: 'limit' } }).svc.request(scope, learner, 9, 'reason here!')).rejects.toMatchObject({
      status: 422, response: { code: 'EXTENSION_LIMIT_REACHED' },
    });
  });

  it('creates, tells admins holding assign_learning (not the learner) and logs activity', async () => {
    const { svc, notifications, activity } = deps();
    const out = await svc.request(scope, learner, 9, 'I was on leave for two weeks');
    expect(out.extension).toEqual({ pending: true });
    await flush();
    expect(notifications.adminsWithPermission).toHaveBeenCalledWith(7, 'assign_learning');
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      type: 'due_extension_requested', userIds: [2, 3], exceptUserId: 5,
      link: '/admin/assign-learning#more-time',
    }));
    expect(activity.record).toHaveBeenCalledWith(scope, expect.objectContaining({ type: 'due_date_extension_requested' }));
  });
});

describe('DueDateExtensionsService.decide', () => {
  it('404 for an unknown request, 409 once decided', async () => {
    await expect(deps({ decision: null }).svc.decide(scope, admin, 11, { approve: false })).rejects.toBeInstanceOf(NotFoundException);
    const decided = deps();
    decided.repository.findForDecision.mockResolvedValue({ status: 'approved' });
    await expect(decided.svc.decide(scope, admin, 11, { approve: false })).rejects.toBeInstanceOf(ConflictException);
  });

  it('approve needs a date strictly after today and a real calendar date', async () => {
    const { svc } = deps();
    await expect(svc.decide(scope, admin, 11, { approve: true })).rejects.toBeInstanceOf(UnprocessableEntityException);
    for (const d of ['2026-12-07', '2026-12-01', '2027-02-30']) {
      await expect(svc.decide(scope, admin, 11, { approve: true, due_date: d })).rejects.toMatchObject({
        response: { code: 'DUE_DATE_NOT_IN_FUTURE' },
      });
    }
  });

  it('approve writes the date, tells the learner with the new date, logs old to new', async () => {
    const { svc, repository, notifications, activity } = deps();
    await svc.decide(scope, admin, 11, { approve: true, due_date: '2026-12-20', note: null });
    expect(repository.approve).toHaveBeenCalledWith(scope, expect.objectContaining({ assignmentId: 3, newDueDate: '2026-12-20' }));
    const n = notifications.notify.mock.calls[0][0];
    expect(n).toMatchObject({ type: 'due_extension_approved', userIds: [5], link: '/my-courses/uuid-9' });
    expect(n.facts).toEqual([{ label: 'New due date', value: '20 December 2026' }]);
    const a = activity.record.mock.calls[0][1];
    expect(a.title).toContain('1 December 2026 to 20 December 2026');
    expect(a.title).not.toMatch(/—/);
  });

  it('decline sends the note when given, a neutral line when not', async () => {
    const withNote = deps();
    await withNote.svc.decide(scope, admin, 11, { approve: false, note: 'Please finish by Friday' });
    expect(withNote.notifications.notify.mock.calls[0][0]).toMatchObject({ type: 'due_extension_declined', body: 'Please finish by Friday' });
    const bare = deps();
    await bare.svc.decide(scope, admin, 11, { approve: false });
    expect(bare.notifications.notify.mock.calls[0][0].body).toMatch(/did not extend/);
  });

  it('409 when a concurrent decision got there first', async () => {
    const { svc } = deps({ approve: false });
    await expect(svc.decide(scope, admin, 11, { approve: true, due_date: '2026-12-20' })).rejects.toBeInstanceOf(ConflictException);
  });
});
