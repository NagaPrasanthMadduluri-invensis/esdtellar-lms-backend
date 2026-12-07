import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { CLOSED_REQUEST_MESSAGE } from '@/common/edstellar-services';

import { ServicesService } from './services.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
const actor = {
  userId: 11,
  email: 'ada@acme.test',
  firstName: 'Ada',
  lastName: 'Lovelace',
} as any;
const staff = { ...actor, userId: 99, firstName: 'Sam', lastName: 'Staff' } as any;

const COURSE_A = '11111111-1111-4111-8111-111111111111';
const COURSE_B = '22222222-2222-4222-8222-222222222222';
const TODAY = new Date('2026-12-07T10:00:00Z');

function target(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    organization_id: 7,
    organization_name: 'Acme',
    ref_no: 'REQ-2026-0005',
    status: 'pending',
    requested_by: 11,
    requester_active: true,
    ...overrides,
  };
}

function makeRepo(overrides: Partial<Record<string, any>> = {}) {
  return {
    list: jest.fn().mockResolvedValue([]),
    counts: jest.fn().mockResolvedValue([]),
    findById: jest.fn().mockResolvedValue({ id: 5, status: 'pending', courses: [] }),
    nextRefNo: jest.fn().mockResolvedValue('REQ-2026-0001'),
    create: jest.fn().mockResolvedValue({ id: 5 }),
    searchCourses: jest.fn().mockResolvedValue({ courses: [], total: 0 }),
    courseCategories: jest.fn().mockResolvedValue([]),
    findActiveCoursesByPublicIds: jest.fn().mockResolvedValue([]),
    findForMessaging: jest.fn().mockResolvedValue(target()),
    listMessages: jest.fn().mockResolvedValue({ messages: [], total: 0 }),
    insertMessage: jest.fn().mockResolvedValue({ id: 1, body: 'hi' }),
    markRead: jest.fn().mockResolvedValue(undefined),
    findByIdForPlatform: jest.fn().mockResolvedValue({ id: 5, status: 'pending', courses: [] }),
    respond: jest.fn().mockResolvedValue({ id: 5, changed: true }),
    ...overrides,
  } as any;
}

function makeNotifier() {
  return {
    notify: jest.fn().mockResolvedValue(undefined),
    notifyPlatform: jest.fn().mockResolvedValue(undefined),
    adminsOf: jest.fn().mockResolvedValue([21, 22]),
  } as any;
}

function make(repoOverrides: Partial<Record<string, any>> = {}) {
  const repo = makeRepo(repoOverrides);
  const notifications = makeNotifier();
  const activity = { record: jest.fn().mockResolvedValue(undefined) } as any;
  return { svc: new ServicesService(repo, activity, notifications), repo, notifications, activity };
}

const flush = () => new Promise((r) => setImmediate(r));

const validCourseRequest = (extra: Record<string, unknown> = {}) =>
  ({
    course_ids: [COURSE_A],
    participants: 12,
    delivery_mode: 'virtual',
    preferred_start_month: '2027-01',
    ...extra,
  }) as any;

describe('ServicesService.searchCourses', () => {
  it('lists by name when q is empty', async () => {
    const { svc, repo } = make();
    await svc.searchCourses({});
    expect(repo.searchCourses).toHaveBeenCalledWith({
      tsquery: null,
      category: undefined,
      limit: 20,
      offset: 0,
    });
  });

  it('clamps limit and offset', async () => {
    const { svc, repo } = make();
    await svc.searchCourses({ limit: 500, offset: -3 });
    expect(repo.searchCourses).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50, offset: 0 }),
    );
  });

  it('falls back to the plain list when q has nothing searchable', async () => {
    const { svc, repo } = make();
    await svc.searchCourses({ q: ':*&|!' });
    expect(repo.searchCourses).toHaveBeenCalledWith(
      expect.objectContaining({ tsquery: null }),
    );
  });

  it('turns q into a prefix query', async () => {
    const { svc, repo } = make();
    await svc.searchCourses({ q: 'alp man' });
    expect(repo.searchCourses).toHaveBeenCalledWith(
      expect.objectContaining({ tsquery: 'alp:* & man:*' }),
    );
  });
});

describe('ServicesService.createCourseRequest', () => {
  it('refuses unknown or inactive course ids with errors.course_ids', async () => {
    const { svc, repo } = make({
      findActiveCoursesByPublicIds: jest
        .fn()
        .mockResolvedValue([{ public_id: COURSE_A, name: 'A', category: 'X' }]),
    });
    const call = svc.createCourseRequest(
      scope,
      actor,
      validCourseRequest({ course_ids: [COURSE_A, COURSE_B] }),
      TODAY,
    );
    await expect(call).rejects.toBeInstanceOf(UnprocessableEntityException);
    const error: any = await call.catch((e) => e);
    expect(error.getResponse().message[0]).toMatch(/^course_ids /);
    expect(error.getResponse().message[0]).toContain(COURSE_B);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('refuses a start month in the past', async () => {
    const { svc } = make();
    await expect(
      svc.createCourseRequest(
        scope,
        actor,
        validCourseRequest({ preferred_start_month: '2026-11' }),
        TODAY,
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('accepts the current month', async () => {
    const { svc, repo } = make({
      findActiveCoursesByPublicIds: jest
        .fn()
        .mockResolvedValue([{ public_id: COURSE_A, name: 'A', category: 'X' }]),
    });
    await svc.createCourseRequest(
      scope,
      actor,
      validCourseRequest({ preferred_start_month: '2026-12' }),
      TODAY,
    );
    expect(repo.create).toHaveBeenCalled();
  });

  it('refuses a start date in the past and an end before the start', async () => {
    const { svc } = make();
    await expect(
      svc.createCourseRequest(
        scope,
        actor,
        validCourseRequest({ preferred_start_month: undefined, start_date: '2026-12-01' }),
        TODAY,
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(
      svc.createCourseRequest(
        scope,
        actor,
        validCourseRequest({
          preferred_start_month: undefined,
          start_date: '2027-02-10',
          end_date: '2027-02-09',
        }),
        TODAY,
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('needs exactly one of month and start date', async () => {
    const { svc } = make();
    await expect(
      svc.createCourseRequest(
        scope,
        actor,
        validCourseRequest({ start_date: '2027-02-10' }),
        TODAY,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.createCourseRequest(
        scope,
        actor,
        validCourseRequest({ preferred_start_month: undefined }),
        TODAY,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('snapshots course names and files it under Course training', async () => {
    const { svc, repo, notifications } = make({
      findActiveCoursesByPublicIds: jest.fn().mockResolvedValue([
        { public_id: COURSE_B, name: 'Beta', category: 'Y' },
        { public_id: COURSE_A, name: 'Alpha', category: 'X' },
      ]),
    });
    await svc.createCourseRequest(
      scope,
      actor,
      validCourseRequest({
        course_ids: [COURSE_A, COURSE_B],
        delivery_mode: 'virtual',
        city: 'Pune',
      }),
      TODAY,
    );
    const input = repo.create.mock.calls[0][1];
    expect(input.kind).toBe('course_training');
    expect(input.service).toBe('Course training');
    // Order of the request is kept, names are copied.
    expect(input.courses).toEqual([
      { public_id: COURSE_A, name: 'Alpha', category: 'X' },
      { public_id: COURSE_B, name: 'Beta', category: 'Y' },
    ]);
    // A city on a virtual request is dropped.
    expect(input.training.city).toBeNull();
    expect(input.timeline).toBe('2027-01');
    expect(input.requestedBy).toBe(11);
    expect(input.contactEmail).toBe('ada@acme.test');

    await flush();
    const platform = notifications.notifyPlatform.mock.calls[0][0];
    expect(platform.title).toBe('Course training: 2 courses, new request');
    expect(platform.title).not.toContain('—');
  });
});

describe('ServicesService messages', () => {
  it.each(['completed', 'declined', 'closed'])(
    'refuses a post when the request is %s',
    async (status) => {
      const { svc, repo } = make({
        findForMessaging: jest.fn().mockResolvedValue(target({ status })),
      });
      const call = svc.postOrgMessage(scope, actor, 5, 'hello');
      await expect(call).rejects.toBeInstanceOf(ConflictException);
      await expect(call).rejects.toThrow(CLOSED_REQUEST_MESSAGE);
      expect(repo.insertMessage).not.toHaveBeenCalled();
    },
  );

  it('is a 404 when the request is not this organization\'s', async () => {
    const { svc, repo } = make({ findForMessaging: jest.fn().mockResolvedValue(null) });
    await expect(svc.postOrgMessage(scope, actor, 5, 'hi')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(repo.findForMessaging).toHaveBeenCalledWith(5, scope);
    expect(repo.insertMessage).not.toHaveBeenCalled();
  });

  it('takes the organization from the request row and the author from the token', async () => {
    const { svc, repo } = make();
    await svc.postOrgMessage(scope, actor, 5, 'hello');
    expect(repo.insertMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 5,
        organizationId: 7,
        side: 'org',
        kind: 'message',
        authorUserId: 11,
        authorName: 'Ada Lovelace',
        body: 'hello',
      }),
    );
  });

  it('tells the requester about an Edstellar message', async () => {
    const { svc, notifications } = make();
    await svc.postPlatformMessage(staff, 5, 'x'.repeat(300));
    await flush();
    const sent = notifications.notify.mock.calls[0][0];
    expect(sent.type).toBe('service_request_message');
    expect(sent.userIds).toEqual([11]);
    expect(sent.organizationId).toBe(7);
    expect(sent.title).toBe('Edstellar wrote about REQ-2026-0005');
    expect(sent.body).toHaveLength(200);
    expect(sent.link).toBe('/admin/services?request=5');
    expect(notifications.adminsOf).not.toHaveBeenCalled();
  });

  it('falls back to the organization admins when the requester is gone', async () => {
    const { svc, notifications } = make({
      findForMessaging: jest
        .fn()
        .mockResolvedValue(target({ requested_by: null, requester_active: false })),
    });
    await svc.postPlatformMessage(staff, 5, 'hello');
    await flush();
    expect(notifications.notify.mock.calls[0][0].userIds).toEqual([21, 22]);
  });

  it('falls back to the admins when the requester is inactive', async () => {
    const { svc, notifications } = make({
      findForMessaging: jest.fn().mockResolvedValue(target({ requester_active: false })),
    });
    await svc.postPlatformMessage(staff, 5, 'hello');
    await flush();
    expect(notifications.notify.mock.calls[0][0].userIds).toEqual([21, 22]);
  });

  it('notifies Edstellar of an org message', async () => {
    const { svc, notifications } = make();
    await svc.postOrgMessage(scope, actor, 5, 'hello');
    await flush();
    const sent = notifications.notifyPlatform.mock.calls[0][0];
    expect(sent.type).toBe('service_request_org_message');
    expect(sent.title).toBe('Acme wrote about REQ-2026-0005');
    expect(sent.link).toBe('/platform/services?request=5');
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('still returns the message when the notification throws', async () => {
    const { svc, notifications } = make();
    notifications.notifyPlatform.mockRejectedValue(new Error('boom'));
    const result = await svc.postOrgMessage(scope, actor, 5, 'hello');
    await flush();
    expect(result.message).toBeDefined();
  });

  it('lists with the closed flag', async () => {
    const { svc } = make({
      findForMessaging: jest.fn().mockResolvedValue(target({ status: 'declined' })),
    });
    const result = await svc.listMessages(scope, 5, {});
    expect(result.closed).toBe(true);
  });

  it('marks read only after finding the request in scope', async () => {
    const { svc, repo } = make();
    await svc.markRead('org', scope, 5);
    expect(repo.markRead).toHaveBeenCalledWith(5, 'org', scope);

    const missing = make({ findForMessaging: jest.fn().mockResolvedValue(null) });
    await expect(missing.svc.markRead('org', scope, 5)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(missing.repo.markRead).not.toHaveBeenCalled();
  });
});

describe('ServicesService.respond', () => {
  it('writes a note as a message and a changed status as a status line', async () => {
    const { svc, repo } = make();
    await svc.respond(5, { status: 'in_discussion', response_note: ' Call Monday ' } as any, staff);
    expect(repo.respond).toHaveBeenCalledWith(
      5,
      expect.objectContaining({
        status: 'in_discussion',
        note: 'Call Monday',
        organizationId: 7,
        authorUserId: 99,
        authorName: 'Sam Staff',
      }),
    );
  });

  it('notifies nobody when nothing changed and there is no note', async () => {
    const { svc, notifications } = make({
      respond: jest.fn().mockResolvedValue({ id: 5, changed: false }),
    });
    await svc.respond(5, { status: 'pending' } as any, staff);
    await new Promise((r) => setImmediate(r));
    expect(notifications.adminsOf).not.toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('still notifies for a note on an unchanged status', async () => {
    const { svc, notifications } = make({
      respond: jest.fn().mockResolvedValue({ id: 5, changed: false }),
    });
    await svc.respond(5, { status: 'pending', response_note: 'Hello' } as any, staff);
    await new Promise((r) => setImmediate(r));
    expect(notifications.adminsOf).toHaveBeenCalled();
  });

  it('signs a staff member without a name as Edstellar, never the email', async () => {
    const { svc, repo } = make();
    await svc.respond(5, { status: 'completed' } as any, { ...staff, firstName: '', lastName: '' });
    expect(repo.respond.mock.calls[0][1].authorName).toBe('Edstellar');
  });

  it('is a 404 for an unknown request', async () => {
    const { svc } = make({ findForMessaging: jest.fn().mockResolvedValue(null) });
    await expect(
      svc.respond(5, { status: 'completed' } as any, staff),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not fail when the tenant notification throws', async () => {
    const { svc, notifications } = make();
    notifications.adminsOf.mockRejectedValue(new Error('boom'));
    await expect(
      svc.respond(5, { status: 'completed', response_note: 'Done' } as any, staff),
    ).resolves.toBeDefined();
  });
});

describe('ServicesService message length', () => {
  const emoji = '\u2764\uFE0F'; // heart + variation selector: 2 code points
  it('refuses more than 2000 code points with a 400 before touching the repository', async () => {
    const { svc, repo } = (() => {
      const repo = makeRepo();
      return { repo, svc: new ServicesService(repo, { record: jest.fn() } as any, makeNotifier() as any) };
    })();
    // 1001 x 2 code points = 2002, though only 1001 visible hearts.
    await expect(svc.postOrgMessage(scope, actor, 5, emoji.repeat(1001))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(repo.insertMessage).not.toHaveBeenCalled();
  });

  it('accepts exactly 2000 code points', async () => {
    const repo = makeRepo();
    const svc = new ServicesService(repo, { record: jest.fn() } as any, makeNotifier() as any);
    await expect(svc.postOrgMessage(scope, actor, 5, emoji.repeat(1000))).resolves.toBeDefined();
  });
});
