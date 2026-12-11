import { CertificatesService, isVirtualSessionType } from './certificates.service';

describe('isVirtualSessionType', () => {
  it('treats Virtual and Webinar as online sittings', () => {
    expect(isVirtualSessionType('Virtual')).toBe(true);
    expect(isVirtualSessionType('Webinar')).toBe(true);
  });

  it('treats ILT and missing types as in person', () => {
    expect(isVirtualSessionType('ILT')).toBe(false);
    expect(isVirtualSessionType(null)).toBe(false);
    expect(isVirtualSessionType(undefined)).toBe(false);
  });
});


describe('CertificatesService.issueForSession (§10.66)', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as never;

  function make(plan: unknown, inserted?: (rows: { userId: number; certificateCode: string }[]) => unknown[]) {
    const repository = {
      sessionCertificateCandidates: jest.fn().mockResolvedValue(plan),
      findCertificatePrefix: jest.fn().mockResolvedValue(null),
      existingCodes: jest.fn().mockResolvedValue(new Set()),
      insertMany: jest.fn((_s: unknown, rows: { userId: number; certificateCode: string }[]) =>
        Promise.resolve(inserted ? inserted(rows) : rows.map((r, i) => ({ id: 100 + i, userId: r.userId, certificateCode: r.certificateCode })))),
    };
    const activity = { record: jest.fn().mockResolvedValue(undefined) };
    const notifications = { notify: jest.fn() };
    const service = new CertificatesService(repository as never, activity as never, notifications as never, { get: () => undefined } as never);
    return { service, repository, activity, notifications };
  }

  it('issues one certificate per eligible learner, with distinct codes, and notifies each once', async () => {
    const { service, repository, notifications, activity } = make({ courseId: 9, title: 'Fire safety', date: '2026-11-20', userIds: [1, 2, 3] });
    await expect(service.issueForSession(scope, 5)).resolves.toEqual({ issued: 3 });
    const rows = repository.insertMany.mock.calls[0][1];
    expect(rows.map((r: { userId: number }) => r.userId)).toEqual([1, 2, 3]);
    expect(new Set(rows.map((r: { certificateCode: string }) => r.certificateCode)).size).toBe(3);
    expect(notifications.notify).toHaveBeenCalledTimes(3);
    const first = notifications.notify.mock.calls[0][0];
    expect(first).toEqual(expect.objectContaining({
      userIds: [1], type: 'certificate_issued', title: 'Session completed: Fire safety',
      link: '/certifications', subjectType: 'certificate', subjectId: 100,
    }));
    expect(first.facts).toEqual(expect.arrayContaining([{ label: 'Date', value: '20 Nov 2026' }]));
    expect(activity.record).toHaveBeenCalledTimes(1);
    expect(activity.record.mock.calls[0][1].detail).toBe('Issued 3 session certificates for "Fire safety"');
  });

  it('does nothing when nobody is owed one (everyone already holds a certificate, or none attended)', async () => {
    const { service, repository, notifications, activity } = make({ courseId: 9, title: 'X', date: null, userIds: [] });
    await expect(service.issueForSession(scope, 5)).resolves.toEqual({ issued: 0 });
    expect(repository.insertMany).not.toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it('notifies only the rows the insert actually created (a concurrent completion took the rest)', async () => {
    const { service, notifications } = make(
      { courseId: 9, title: 'X', date: null, userIds: [1, 2] },
      (rows) => [{ id: 7, userId: rows[1].userId, certificateCode: rows[1].certificateCode }],
    );
    await expect(service.issueForSession(scope, 5)).resolves.toEqual({ issued: 1 });
    expect(notifications.notify).toHaveBeenCalledTimes(1);
    expect(notifications.notify.mock.calls[0][0].userIds).toEqual([2]);
  });

  it('never throws into the completion that called it', async () => {
    const { service, repository } = make(null);
    repository.sessionCertificateCandidates.mockRejectedValue(new Error('db down'));
    await expect(service.issueForSession(scope, 5)).resolves.toEqual({ issued: 0 });
  });
});

describe('CertificatesService.getForAdmin (2026-11-30)', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as never;
  const row = {
    id: 4, userId: 99, certificateCode: 'EDSA2F9BD3', firstName: 'Asha', lastName: 'Rao',
    courseName: 'Fire safety', journeyName: null, organizationName: 'Acme', organizationLogoUrl: null,
    signatoryName: null, signatoryTitle: null, issuedAt: '2026-11-20', finalScore: null, isRevoked: 1,
    category: null, durationMinutes: 60, sessionId: null, journeyId: null,
  };
  function make(found: unknown) {
    const repository = { findDetailById: jest.fn().mockResolvedValue(found) };
    const service = new CertificatesService(repository as never, {} as never, {} as never, { get: () => 'https://lms.example.com' } as never);
    return { service, repository };
  }

  it("opens any certificate in the admin's organization, revoked or not, as the learner's document", async () => {
    const { service, repository } = make(row);
    const doc = await service.getForAdmin(scope, 4);
    expect(repository.findDetailById).toHaveBeenCalledWith(scope, 4);
    expect(doc).toMatchObject({ id: 4, learnerName: 'Asha Rao', certificateCode: 'EDSA2F9BD3', isRevoked: true, kind: 'course' });
    expect(doc.qrDataUrl).toMatch(/^data:image\/png;base64,/);
  });

  it('another organization is a 404, not a 403', async () => {
    await expect(make(null).service.getForAdmin(scope, 4)).rejects.toThrow('Certificate not found');
  });
});

describe('CertificatesService.listForLearner LinkedIn links (2026-12-02)', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as never;
  const rows = [
    { id: 1, certificateCode: 'EDSA', courseName: 'Fire safety', journeyName: null, sessionId: null, journeyId: null, issuedAt: '2026-11-02 09:00:00+00', finalScore: 90, isRevoked: 0 },
    { id: 2, certificateCode: 'EDSB', courseName: 'Old course', journeyName: null, sessionId: null, journeyId: null, issuedAt: '2026-10-02 09:00:00+00', finalScore: 80, isRevoked: 1 },
  ];
  function make(org: unknown) {
    const repository = {
      listForLearner: jest.fn().mockResolvedValue(rows),
      linkedInIssuer: jest.fn().mockResolvedValue(org),
    };
    const service = new CertificatesService(repository as never, {} as never, {} as never, { get: () => 'https://lms.example' } as never);
    return service;
  }

  it('gives a valid certificate both links, naming the employer by page ID', async () => {
    const list = await make({ name: 'Lumen Works', pageId: '42', isPlatform: false }).listForLearner(scope, 5);
    const add = new URL(list[0].linkedin!.addToProfileUrl);
    expect(add.searchParams.get('organizationId')).toBe('42');
    expect(add.searchParams.get('certUrl')).toBe('https://lms.example/verify/EDSA');
    expect(list[0].linkedin!.shareUrl).toContain(encodeURIComponent('https://lms.example/verify/EDSA'));
  });

  it('gives a revoked certificate no LinkedIn links', async () => {
    const list = await make({ name: 'Lumen Works', pageId: null, isPlatform: false }).listForLearner(scope, 5);
    expect(list[1].linkedin).toBeNull();
    expect(new URL(list[0].linkedin!.addToProfileUrl).searchParams.get('organizationName')).toBe('Lumen Works');
  });
});

describe('CertificatesService: completion never depends on a certificate (2026-12-11)', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as never;
  const snapshot = (over: Record<string, unknown> = {}) => ({
    totalLessons: 2, completedLessons: 2, hasAssessment: false, hasPassed: false, bestScore: null,
    sessionId: null, externalCertificationId: null, courseName: 'C', certificateEnabled: true,
    completionRule: null, completionRecorded: false, assessments: [], ...over,
  });

  function make(snap: ReturnType<typeof snapshot>, existing: unknown = null) {
    const repository = {
      getCompletionSnapshot: jest.fn().mockResolvedValue(snap),
      findByUserAndCourse: jest.fn().mockResolvedValue(existing),
      recordCompletion: jest.fn().mockResolvedValue(true),
      findLearner: jest.fn().mockResolvedValue({ id: 3, role: 'learner' }),
      findCourse: jest.fn().mockResolvedValue({ id: 5, name: 'C' }),
      findCertificatePrefix: jest.fn().mockResolvedValue(null),
      existingCodes: jest.fn().mockResolvedValue(new Set()),
      codeExists: jest.fn().mockResolvedValue(false),
      insert: jest.fn().mockResolvedValue(42),
    };
    const activity = { record: jest.fn().mockResolvedValue(undefined) };
    const notifications = { notify: jest.fn() };
    const service = new CertificatesService(repository as never, activity as never, notifications as never, { get: () => undefined } as never);
    return { service, repository, notifications };
  }

  it('a recorded completion is complete whatever the lessons say now', () => {
    const { service } = make(snapshot());
    expect(service.evaluate(snapshot({ completedLessons: 1, completionRecorded: true }) as never).complete).toBe(true);
  });

  it('records the completion of a session training and an external certification without minting', async () => {
    for (const over of [{ sessionId: 9 }, { externalCertificationId: 4 }]) {
      const { service, repository } = make(snapshot(over));
      await expect(service.autoIssue(scope, 3, 5)).resolves.toBeNull();
      expect(repository.recordCompletion).toHaveBeenCalledWith(scope, 3, 5, false);
      expect(repository.insert).not.toHaveBeenCalled();
    }
  });

  it('records a certificate-off completion once and mints nothing', async () => {
    const { service, repository, notifications } = make(snapshot({ certificateEnabled: false }));
    await expect(service.autoIssue(scope, 3, 5)).resolves.toBeNull();
    expect(repository.recordCompletion).toHaveBeenCalledTimes(1);
    expect(repository.insert).not.toHaveBeenCalled();
    expect(notifications.notify).toHaveBeenCalledTimes(1);
  });

  it('refuses a manual issue on a certificate-off course with a 409 and a code', async () => {
    const { service, repository } = make(snapshot({ certificateEnabled: false }));
    await expect(service.issueManually(scope, 3, 5, 1)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'CERTIFICATE_DISABLED', message: expect.stringMatching(/switched off/) }),
    });
    expect(repository.insert).not.toHaveBeenCalled();
    expect(repository.recordCompletion).not.toHaveBeenCalled();
  });

  it('a manual issue records the completion it attests', async () => {
    const { service, repository } = make(snapshot({ completedLessons: 0 }));
    const out = await service.issueManually(scope, 3, 5, 1);
    expect(out).toEqual(expect.objectContaining({ id: 42, hadCompleted: false }));
    expect(repository.recordCompletion).toHaveBeenCalledWith(scope, 3, 5, false);
  });
});
