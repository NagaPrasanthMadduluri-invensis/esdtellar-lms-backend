import { MyDataService } from './my-data.service';

/** A repository whose every per-user read is empty, except what a test sets. */
function make(over: Record<string, any> = {}) {
  const empty = () => jest.fn().mockResolvedValue([]);
  const repository = new Proxy(
    {
      profile: jest.fn().mockResolvedValue({
        id: 77,
        first_name: 'Asha',
        last_name: 'Rao',
        email: 'asha@example.com',
        organization_name: 'Acme',
      }),
      emailPreferences: jest.fn().mockResolvedValue(null),
      counts: jest.fn().mockResolvedValue({ progress_shares: 2 }),
      ...over,
    } as Record<string, jest.Mock>,
    {
      get: (target, key: string) => (target[key] ??= empty()),
    },
  ) as any;
  const consentLog = { history: jest.fn().mockResolvedValue([]) } as any;
  const notifications = { notify: jest.fn() } as any;
  const config = { get: jest.fn().mockReturnValue('') } as any;
  return {
    svc: new MyDataService(repository, notifications, consentLog, config),
    repository,
  };
}

describe('MyDataService.exportAll: progress shares (0100, DSAR)', () => {
  const shares = [
    {
      range_from: '2026-11-10',
      range_to: '2026-12-09',
      created_at: '2026-12-09 10:00:00+05:30',
      expires_at: '2027-01-08 10:00:00+05:30',
      status: 'stopped',
      stopped_at: '2026-12-10 09:00:00+05:30',
      recipient_name: 'Ravi Menon',
    },
    {
      range_from: '2026-09-01',
      range_to: '2026-09-30',
      created_at: '2026-10-01 10:00:00+05:30',
      expires_at: '2026-10-31 10:00:00+05:30',
      status: 'expired',
      stopped_at: null,
      recipient_name: null,
    },
  ];

  it('lists who the subject shared their progress with, read by their own id', async () => {
    const { svc, repository } = make({ progressShares: jest.fn().mockResolvedValue(shares) });
    const out = await svc.exportAll(77);
    expect(repository.progressShares).toHaveBeenCalledWith(77);
    expect(out.learning.progress_shares).toEqual(shares);
  });

  it('carries dates, status, stop and recipient name only, no recipient email', async () => {
    const { svc } = make({ progressShares: jest.fn().mockResolvedValue(shares) });
    const out = await svc.exportAll(77);
    for (const share of out.learning.progress_shares) {
      expect(Object.keys(share).sort()).toEqual(
        ['created_at', 'expires_at', 'range_from', 'range_to', 'recipient_name', 'status', 'stopped_at'],
      );
    }
  });

  it('is an empty list when the subject never shared', async () => {
    const { svc } = make();
    expect((await svc.exportAll(77)).learning.progress_shares).toEqual([]);
  });

  it('counts the shares in the on-screen summary', async () => {
    const { svc } = make();
    expect((await svc.summary(77)).counts).toMatchObject({ progress_shares: 2 });
  });
});
