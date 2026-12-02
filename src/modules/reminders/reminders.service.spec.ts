import { RemindersService } from './reminders.service';

function deps(rows: any[], already: string[] = []) {
  const repository = {
    overdueSinceYesterday: jest.fn().mockResolvedValue(rows),
    recentlyReminded: jest.fn().mockResolvedValue(new Set(already)),
  } as any;
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) } as any;
  return { svc: new RemindersService(repository, notifications), repository, notifications };
}

describe('RemindersService.sendOverdue (2026-12-02)', () => {
  const row = { user_id: 5, organization_id: 7, course_id: 9, course_name: 'Fire Safety', due_date: '2026-12-01', days_left: -1 };

  it('sends one course_overdue notice per unfinished course, naming it, with no em dash', async () => {
    const { svc, notifications, repository } = deps([row]);
    await expect(svc.sendOverdue()).resolves.toEqual({ sent: 1, skipped: 0 });
    expect(repository.recentlyReminded).toHaveBeenCalledWith(7, 'course_overdue');
    const n = notifications.notify.mock.calls[0][0];
    expect(n).toEqual(expect.objectContaining({
      type: 'course_overdue', userIds: [5], organizationId: 7, subjectType: 'course', subjectId: 9,
      title: '"Fire Safety" is overdue',
    }));
    expect(n.body).toContain('1 December 2026');
    expect(n.body).not.toMatch(/—/);
  });

  it('never sends the same course twice (deduped over the last week)', async () => {
    const { svc, notifications } = deps([row], ['5:9']);
    await expect(svc.sendOverdue()).resolves.toEqual({ sent: 0, skipped: 1 });
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('never throws when the sweep fails', async () => {
    const { svc, repository } = deps([]);
    repository.overdueSinceYesterday.mockRejectedValue(new Error('db down'));
    await expect(svc.sendOverdue()).resolves.toEqual({ sent: 0, skipped: 0 });
  });
});
