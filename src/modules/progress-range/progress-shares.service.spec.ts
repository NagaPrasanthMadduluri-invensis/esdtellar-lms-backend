import {
  ForbiddenException,
  GoneException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { ProgressSharesService, shareJson } from './progress-shares.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
const UUID = '0b6f6b3a-5d43-4f37-9d6c-2f7f0c4d9a10';

const user = (o: Partial<Record<string, unknown>>) =>
  ({ userId: 77, role: 'learner', firstName: 'Asha', lastName: 'Rao', email: 'a@x', permissions: [], ...o }) as any;
const learner = user({});
const manager = user({ userId: 88, firstName: 'Ravi', lastName: 'Menon' });
const formerManager = user({ userId: 89, firstName: 'Meera', lastName: 'Shah' });
const otherLearner = user({ userId: 91, firstName: 'Kiran', lastName: 'Das' });
const admin = user({ userId: 5, role: 'admin', permissions: ['view_employees'] });
const limitedAdmin = user({ userId: 6, role: 'admin', permissions: ['view_reports'] });

const row = (o: Partial<Record<string, unknown>> = {}) => ({
  id: 3,
  public_id: UUID,
  organization_id: 7,
  learner_id: 77,
  learner_name: 'Asha Rao',
  learner_is_active: 1,
  learner_manager_id: 88,
  manager_id: 88,
  manager_name: 'Ravi Menon',
  manager_email: 'ravi@example.com',
  range_from: '2026-11-10',
  range_to: '2026-12-09',
  created_at: '2026-12-09 10:00:00+05:30',
  expires_at: '2027-01-08 10:00:00+05:30',
  status: 'active',
  stopped_at: null,
  expired: false,
  ...o,
});

function make(found: ReturnType<typeof row> | null = row(), over: Record<string, any> = {}) {
  const repository = {
    activeManagerOf: jest.fn().mockResolvedValue({ id: 88, name: 'Ravi Menon', email: 'ravi@example.com' }),
    currentFor: jest.fn().mockResolvedValue(found),
    createReplacing: jest.fn().mockResolvedValue({ id: 3, replacedIds: [2] }),
    findById: jest.fn().mockResolvedValue(found),
    findByPublicId: jest.fn().mockResolvedValue(found),
    stop: jest.fn().mockResolvedValue(true),
    viewedToday: jest.fn().mockResolvedValue(false),
    ...over,
  } as any;
  const progress = {
    resolve: jest.fn((from: string, to: string) => ({ from, to, days: 30 })),
    build: jest.fn().mockResolvedValue({ range: { from: '2026-11-10', to: '2026-12-09' } }),
  } as any;
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) } as any;
  const activity = { record: jest.fn().mockResolvedValue(undefined) } as any;
  return {
    svc: new ProgressSharesService(repository, progress, notifications, activity),
    repository,
    progress,
    notifications,
    activity,
  };
}

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (error) {
    return { error, body: (error as any).getResponse?.() };
  }
  throw new Error('expected a refusal');
}

describe('ProgressSharesService.view', () => {
  it('lets the current manager see the shared range, as the manager sees it', async () => {
    const { svc, progress, activity } = make();
    const out = await svc.view(scope, manager, UUID);
    expect(progress.build).toHaveBeenCalledWith(scope, 77, '2026-11-10', '2026-12-09', 'manager');
    expect(out.share).toMatchObject({ id: UUID, status: 'active', learner: { id: 77, name: 'Asha Rao' } });
    expect(activity.record).toHaveBeenCalledWith(scope, expect.objectContaining({ type: 'progress_share.viewed', subjectId: 3 }));
  });

  it('lets an admin with view_employees see it', async () => {
    const { svc } = make();
    await expect(svc.view(scope, admin, UUID)).resolves.toHaveProperty('progress');
  });

  it.each([
    ['a former manager', formerManager],
    ['another learner', otherLearner],
    ['the learner themselves', learner],
    ['an admin without view_employees', limitedAdmin],
  ])('refuses %s with 403 SHARE_NOT_YOUR_REPORT', async (_label, viewer) => {
    const { svc, progress } = make();
    const { error, body } = await codeOf(svc.view(scope, viewer, UUID));
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(body.code).toBe('SHARE_NOT_YOUR_REPORT');
    expect(JSON.stringify(body)).not.toContain('Asha');
    expect(progress.build).not.toHaveBeenCalled();
  });

  it('checks the reporting line now: a new manager may, the old one may not', async () => {
    const moved = row({ learner_manager_id: 89 });
    await expect(make(moved).svc.view(scope, formerManager, UUID)).resolves.toHaveProperty('progress');
    const { error } = await codeOf(make(moved).svc.view(scope, manager, UUID));
    expect(error).toBeInstanceOf(ForbiddenException);
  });

  it('answers 403 before 410, so a stranger learns nothing about an ended share', async () => {
    const { error } = await codeOf(make(row({ status: 'stopped', stopped_at: 'x' })).svc.view(scope, otherLearner, UUID));
    expect(error).toBeInstanceOf(ForbiddenException);
  });

  it('answers 410 SHARE_STOPPED with the minimal share only', async () => {
    const { svc, progress } = make(row({ status: 'stopped', stopped_at: '2026-12-10 09:00:00+05:30' }));
    const { error, body } = await codeOf(svc.view(scope, manager, UUID));
    expect(error).toBeInstanceOf(GoneException);
    expect(body.code).toBe('SHARE_STOPPED');
    expect(body.share).toEqual({
      learner: { name: 'Asha Rao' },
      from: '2026-11-10',
      to: '2026-12-09',
      expiresAt: '2027-01-08 10:00:00+05:30',
      stoppedAt: '2026-12-10 09:00:00+05:30',
    });
    expect(progress.build).not.toHaveBeenCalled();
  });

  it('answers 410 SHARE_EXPIRED once expires_at has passed', async () => {
    const { body } = await codeOf(make(row({ expired: true })).svc.view(scope, manager, UUID));
    expect(body.code).toBe('SHARE_EXPIRED');
  });

  it('answers 410 SHARE_EXPIRED, not STOPPED, for a share closed at its expiry by a replacement (F2)', async () => {
    // The replacement UPDATE closes an already-expired row with stopped_at = expires_at,
    // and the repository reads that row as expired.
    const closed = row({
      status: 'stopped',
      stopped_at: '2027-01-08 10:00:00+05:30',
      expired: true,
    });
    const { error, body } = await codeOf(make(closed).svc.view(scope, manager, UUID));
    expect(error).toBeInstanceOf(GoneException);
    expect(body.code).toBe('SHARE_EXPIRED');
    expect(body.share.stoppedAt).toBeNull();
  });

  it.each([
    ['the manager', manager],
    ['an admin with view_employees', admin],
    ['a stranger', otherLearner],
  ])('answers 404 SHARE_NOT_FOUND to %s when the learner is deactivated (F3)', async (_label, viewer) => {
    const { svc, progress, activity } = make(row({ learner_is_active: 0 }));
    const { error, body } = await codeOf(svc.view(scope, viewer, UUID));
    expect(error).toBeInstanceOf(NotFoundException);
    expect(body.code).toBe('SHARE_NOT_FOUND');
    expect(JSON.stringify(body)).not.toContain('Asha');
    expect(progress.build).not.toHaveBeenCalled();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it('answers 404, not 410, for a deactivated learner\'s ended share (F3)', async () => {
    const { error } = await codeOf(
      make(row({ learner_is_active: 0, status: 'stopped', stopped_at: 'x' })).svc.view(scope, manager, UUID),
    );
    expect(error).toBeInstanceOf(NotFoundException);
  });

  it('answers 404 for an unknown id and for one that is not a uuid', async () => {
    const unknown = make(null);
    expect((await codeOf(unknown.svc.view(scope, manager, UUID))).error).toBeInstanceOf(NotFoundException);
    const bad = make();
    expect((await codeOf(bad.svc.view(scope, manager, 'not-a-uuid'))).error).toBeInstanceOf(NotFoundException);
    expect(bad.repository.findByPublicId).not.toHaveBeenCalled();
  });

  it('logs one view per viewer per share per day', async () => {
    const { svc, activity } = make(row(), { viewedToday: jest.fn().mockResolvedValue(true) });
    await svc.view(scope, manager, UUID);
    expect(activity.record).not.toHaveBeenCalled();
  });
});

describe('ProgressSharesService.create', () => {
  it('refuses with 422 NO_MANAGER when the learner has no active manager', async () => {
    const { svc, repository } = make(row(), { activeManagerOf: jest.fn().mockResolvedValue(null) });
    const { error, body } = await codeOf(svc.create(scope, learner, '2026-11-10', '2026-12-09'));
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect(body.code).toBe('NO_MANAGER');
    expect(repository.createReplacing).not.toHaveBeenCalled();
  });

  it('passes a refused range through untouched', async () => {
    const { svc, progress, repository } = make();
    progress.resolve.mockImplementation(() => {
      throw new UnprocessableEntityException({ code: 'RANGE_FUTURE', message: 'x', errors: { to: 'y' } });
    });
    const { body } = await codeOf(svc.create(scope, learner, '2026-11-10', '2099-01-01'));
    expect(body.code).toBe('RANGE_FUTURE');
    expect(repository.createReplacing).not.toHaveBeenCalled();
  });

  it('creates the share, records the replaced one as stopped, and tells the manager', async () => {
    const { svc, repository, activity, notifications } = make();
    const out = await svc.create(scope, learner, '2026-11-09', '2026-12-09');
    expect(repository.createReplacing).toHaveBeenCalledWith(scope, 77, 88, '2026-11-09', '2026-12-09');
    expect(out.share).toMatchObject({ id: UUID, status: 'active', manager: { id: 88, name: 'Ravi Menon', email: 'ravi@example.com' } });
    const entries = activity.record.mock.calls[0][1];
    expect(entries.map((e: any) => [e.type, e.subjectId])).toEqual([
      ['progress_share.stopped', 2],
      ['progress_share.created', 3],
    ]);
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userIds: [88],
        type: 'progress_shared',
        body: 'Asha Rao shared their progress, 9 Nov 2026 to 9 Dec 2026.',
        link: `/team-learning/shared/${UUID}`,
        subjectType: 'progress_share',
        subjectId: 3,
      }),
    );
  });

  it('still answers when the notice fails', async () => {
    const { svc, notifications } = make();
    notifications.notify.mockReturnValue(Promise.reject(new Error('smtp down')));
    await expect(svc.create(scope, learner, '2026-11-10', '2026-12-09')).resolves.toHaveProperty('share');
  });
});

describe('ProgressSharesService.stop and current', () => {
  it('stops the owner\'s active share and records it', async () => {
    const { svc, repository, activity } = make(row(), {
      findById: jest.fn().mockResolvedValue(row({ status: 'stopped', stopped_at: 'now' })),
    });
    const out = await svc.stop(scope, learner, UUID);
    expect(repository.stop).toHaveBeenCalledWith(scope, 3);
    expect(out.share.status).toBe('stopped');
    expect(activity.record).toHaveBeenCalledWith(scope, expect.objectContaining({ type: 'progress_share.stopped' }));
  });

  it('refuses another learner with 403', async () => {
    const { svc, repository } = make();
    expect((await codeOf(svc.stop(scope, otherLearner, UUID))).error).toBeInstanceOf(ForbiddenException);
    expect(repository.stop).not.toHaveBeenCalled();
  });

  it('returns an already stopped share unchanged, with no new activity', async () => {
    const { svc, repository, activity } = make(row({ status: 'stopped', stopped_at: 'then' }));
    const out = await svc.stop(scope, learner, UUID);
    expect(out.share.status).toBe('stopped');
    expect(repository.stop).not.toHaveBeenCalled();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it('gives the current manager and the live share', async () => {
    const { svc } = make();
    await expect(svc.current(scope, learner)).resolves.toEqual({
      manager: { id: 88, name: 'Ravi Menon', email: 'ravi@example.com' },
      share: shareJson(row() as any),
    });
  });
});

describe('shareJson status (F2)', () => {
  it('reads a stopped row as stopped, with its stoppedAt', () => {
    const json = shareJson(row({ status: 'stopped', stopped_at: '2026-12-10 09:00:00+05:30' }) as any);
    expect(json).toMatchObject({ status: 'stopped', stoppedAt: '2026-12-10 09:00:00+05:30' });
  });

  it('reads a row closed at its own expiry as expired, with no stoppedAt', () => {
    const json = shareJson(
      row({ status: 'stopped', stopped_at: '2027-01-08 10:00:00+05:30', expired: true }) as any,
    );
    expect(json).toMatchObject({ status: 'expired', stoppedAt: null });
  });

  it('reads an active row past its expiry as expired', () => {
    expect(shareJson(row({ expired: true }) as any).status).toBe('expired');
  });
});
