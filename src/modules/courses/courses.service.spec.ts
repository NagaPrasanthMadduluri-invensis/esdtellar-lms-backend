import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { CoursesService } from './courses.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as never;

function make(course: Record<string, unknown> | null) {
  const repository = {
    findById: jest.fn().mockResolvedValue(course),
    deleteCourse: jest.fn().mockResolvedValue(undefined),
    findLearner: jest.fn().mockResolvedValue({ id: 5 }),
    findAssignment: jest.fn().mockResolvedValue(null),
    createAssignment: jest.fn().mockResolvedValue({ inserted: 1, refusal: null }),
    filterLearnersInOrg: jest.fn().mockResolvedValue([5]),
    createAssignments: jest.fn().mockResolvedValue({ inserted: 1, refusal: null }),
    countWithoutAssignment: jest.fn().mockResolvedValue(1),
    findPendingRequest: jest.fn().mockResolvedValue(null),
    seatsTaken: jest.fn().mockResolvedValue(0),
    createRequest: jest.fn().mockResolvedValue({ id: 11, created: true }),
    courseEmailFacts: jest.fn().mockResolvedValue({ lessonCount: 0, totalMinutes: 0, assessmentCount: 0, journeyTitles: null }),
  };
  const media = { discardCourseThumbnail: jest.fn().mockResolvedValue(undefined) };
  const service = new CoursesService(repository as never, media as never, {} as never, { record: jest.fn() } as never, { notify: jest.fn(), adminsWithPermission: jest.fn().mockResolvedValue([1]) } as never, { enqueueLesson: jest.fn(), enqueueCourse: jest.fn(), removeLesson: jest.fn() } as never);
  return { service, repository, media };
}

const own = { id: 3, organizationId: 7, sessionId: null, archivedAt: null, thumbnailUrl: '/t.png' };

describe('CoursesService.remove', () => {
  it('404s an id outside the org and deletes nothing', async () => {
    const { service, repository } = make(null);
    await expect(service.remove(scope, 3)).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.deleteCourse).not.toHaveBeenCalled();
  });

  it('refuses platform content and a session training with 422', async () => {
    for (const c of [{ ...own, organizationId: 1 }, { ...own, sessionId: 9 }]) {
      const { service, repository } = make(c);
      await expect(service.remove(scope, 3)).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(repository.deleteCourse).not.toHaveBeenCalled();
    }
  });

  it('deletes its own course and drops the picture', async () => {
    const { service, repository, media } = make(own);
    await expect(service.remove(scope, 3)).resolves.toEqual({ message: 'Course deleted' });
    expect(repository.deleteCourse).toHaveBeenCalledWith(scope, 3);
    expect(media.discardCourseThumbnail).toHaveBeenCalledWith('/t.png');
  });
});

describe('assigning an archived course', () => {
  const archived = { ...own, archivedAt: '2026-11-01T00:00:00Z' };

  it('single assign answers 422 and creates nothing', async () => {
    const { service, repository } = make(archived);
    await expect(service.assign(scope, 3, 1, { user_id: 5 } as never)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(repository.createAssignment).not.toHaveBeenCalled();
  });

  it('bulk assign answers 422 and creates nothing', async () => {
    const { service, repository } = make(archived);
    await expect(service.createAssignments(scope, 3, { user_ids: [5] } as never, 1)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(repository.createAssignments).not.toHaveBeenCalled();
  });

  it('a live course still assigns', async () => {
    const { service, repository } = make(own);
    await expect(service.assign(scope, 3, 1, { user_id: 5 } as never)).resolves.toEqual(expect.objectContaining({ created: true }));
    expect(repository.createAssignment).toHaveBeenCalled();
  });
});

describe('course availability (0112)', () => {
  const day = (offset: number) => {
    const d = new Date(Date.now() + offset * 86_400_000);
    return d.toISOString().slice(0, 10);
  };
  const conflictCode = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictException);
      return ((e as ConflictException).getResponse() as { code: string }).code;
    }
    throw new Error('expected a 409');
  };

  it('single assign refuses outside the window with 409 and writes nothing', async () => {
    for (const [c, code] of [
      [{ ...own, availableFrom: day(5) }, 'not_open_yet'],
      [{ ...own, availableUntil: day(-5) }, 'closed'],
    ] as const) {
      const { service, repository } = make(c);
      expect(await conflictCode(service.assign(scope, 3, 1, { user_id: 5, due_date: '2027-01-01' } as never))).toBe(code);
      expect(repository.createAssignment).not.toHaveBeenCalled();
    }
  });

  it('assign passes the seat limit to the guarded insert and answers its refusal with 409 full', async () => {
    const { service, repository } = make({ ...own, seatLimit: 2, name: 'C' });
    repository.createAssignment.mockResolvedValue({ inserted: 0, refusal: { code: 'full', message: 'C is full' } });
    expect(await conflictCode(service.assign(scope, 3, 1, { user_id: 5 } as never))).toBe('full');
    expect(repository.createAssignment).toHaveBeenCalledWith(expect.objectContaining({ seatLimit: 2 }));
  });

  it('bulk assign after the window closes still updates learners who already hold it', async () => {
    const { service, repository } = make({ ...own, availableUntil: day(-5), name: 'C' });
    repository.countWithoutAssignment.mockResolvedValue(0);
    await expect(
      service.createAssignments(scope, 3, { user_ids: [5], due_date: '2027-01-01' } as never, 1),
    ).resolves.toEqual(expect.objectContaining({ assigned: 1 }));
    repository.countWithoutAssignment.mockResolvedValue(1);
    expect(await conflictCode(service.createAssignments(scope, 3, { user_ids: [5], due_date: '2027-01-01' } as never, 1))).toBe('closed');
  });

  it('an admin assign of an approval-required course is not held pending', async () => {
    const { service, repository } = make({ ...own, enrolmentRequiresApproval: 1 });
    await expect(service.assign(scope, 3, 1, { user_id: 5 } as never)).resolves.toEqual(expect.objectContaining({ created: true }));
    expect(repository.createAssignment).toHaveBeenCalled();
    expect(repository.createRequest).not.toHaveBeenCalled();
  });

  it('self-enrol on an approval-required course creates a pending request, not an assignment', async () => {
    const open = { ...own, name: 'C', selfEnrol: 1, isActive: 1, enrolmentRequiresApproval: 1 };
    const { service, repository } = make(open);
    const user = { userId: 5, firstName: 'A', lastName: 'B' } as never;
    await expect(service.selfEnrol(scope, 3, user)).resolves.toEqual({
      enrolled: false,
      already: false,
      course_id: 3,
      request: { id: 11, status: 'pending' },
    });
    expect(repository.createAssignment).not.toHaveBeenCalled();
  });

  it('self-enrol refuses a full approval-required course before creating a request', async () => {
    const open = { ...own, name: 'C', selfEnrol: 1, isActive: 1, enrolmentRequiresApproval: 1, seatLimit: 1 };
    const { service, repository } = make(open);
    repository.seatsTaken.mockResolvedValue(1);
    expect(await conflictCode(service.selfEnrol(scope, 3, { userId: 5 } as never))).toBe('full');
    expect(repository.createRequest).not.toHaveBeenCalled();
  });
});

describe('CoursesService.duplicate', () => {
  it('404s an id outside the org and copies nothing', async () => {
    const { service, repository } = make(null);
    (repository as Record<string, unknown>).duplicateCourse = jest.fn();
    await expect(service.duplicate(scope, 3)).rejects.toBeInstanceOf(NotFoundException);
    expect((repository as unknown as { duplicateCourse: jest.Mock }).duplicateCourse).not.toHaveBeenCalled();
  });

  it('refuses platform content, a session training and companion courses with 422', async () => {
    for (const c of [
      { ...own, organizationId: 1 },
      { ...own, sessionId: 9 },
      { ...own, externalCertificationId: 4 },
      { ...own, xapiCompletionId: 6 },
    ]) {
      const { service, repository } = make(c);
      const duplicateCourse = jest.fn();
      (repository as Record<string, unknown>).duplicateCourse = duplicateCourse;
      await expect(service.duplicate(scope, 3)).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(duplicateCourse).not.toHaveBeenCalled();
    }
  });
});
