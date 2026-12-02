import { ConflictException, UnprocessableEntityException } from '@nestjs/common';

import { DEFAULT_DEPARTMENTS, OptionNotOfferedError, OrgOptionsService } from './org-options.service';

const ORG = 7;

const row = (id: number, name: string, active = 1) => ({ id, name, sort_order: 0, is_active: active });

function makeRepo(departments = [row(1, 'Sales'), row(2, 'HR'), row(3, 'Legal', 0)]) {
  return {
    listLocations: jest.fn().mockResolvedValue([row(10, 'Pune')]),
    listDepartments: jest.fn().mockImplementation((_org: number, activeOnly: boolean) =>
      Promise.resolve(activeOnly ? departments.filter((d) => d.is_active === 1) : departments)),
    listJobLevels: jest.fn().mockResolvedValue([row(20, 'Senior')]),
    replaceDepartments: jest.fn().mockResolvedValue(undefined),
    seedDepartments: jest.fn().mockResolvedValue(undefined),
    seedJobLevels: jest.fn().mockResolvedValue(undefined),
  } as any;
}

describe('OrgOptionsService.setDepartments', () => {
  it('keeps ids, renames by id, and adds new names without an id', async () => {
    const repo = makeRepo();
    await new OrgOptionsService(repo).setDepartments(ORG, {
      departments: [{ id: 1, name: 'Sales & Growth' }, { id: 2, name: 'HR' }, { name: ' Analytics ' }],
    });
    expect(repo.replaceDepartments).toHaveBeenCalledWith(ORG, [
      { id: 1, name: 'Sales & Growth' },
      { id: 2, name: 'HR' },
      { id: null, name: 'Analytics' },
    ]);
  });

  it('a new entry spelled like an existing record reuses that record (restores a retired one)', async () => {
    const repo = makeRepo();
    await new OrgOptionsService(repo).setDepartments(ORG, { departments: [{ name: 'legal' }] });
    expect(repo.replaceDepartments).toHaveBeenCalledWith(ORG, [{ id: 3, name: 'Legal' }]);
  });

  it('refuses an id that is not this organization\'s', async () => {
    const repo = makeRepo();
    await expect(new OrgOptionsService(repo).setDepartments(ORG, { departments: [{ id: 999, name: 'X' }] }))
      .rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(repo.replaceDepartments).not.toHaveBeenCalled();
  });

  it('refuses the same name twice in one list, in any case', async () => {
    const repo = makeRepo();
    await expect(new OrgOptionsService(repo).setDepartments(ORG, { departments: [{ name: 'Ops' }, { name: 'ops' }] }))
      .rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses renaming onto a department outside the new set', async () => {
    const repo = makeRepo();
    await expect(new OrgOptionsService(repo).setDepartments(ORG, { departments: [{ id: 1, name: 'Legal' }] }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(repo.replaceDepartments).not.toHaveBeenCalled();
  });

  it('turns a unique-index race into a 409', async () => {
    const repo = makeRepo();
    repo.replaceDepartments.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' }));
    await expect(new OrgOptionsService(repo).setDepartments(ORG, { departments: [{ id: 1, name: 'HR2' }, { id: 2, name: 'HR' }] }))
      .rejects.toBeInstanceOf(ConflictException);
  });
});

describe('OrgOptionsService validators', () => {
  it('assertDepartment returns the entry (id + list spelling), null for blank', async () => {
    const svc = new OrgOptionsService(makeRepo());
    await expect(svc.assertDepartment(ORG, ' sales ')).resolves.toEqual({ id: 1, name: 'Sales' });
    await expect(svc.assertDepartment(ORG, '')).resolves.toBeNull();
    await expect(svc.assertDepartment(ORG, null)).resolves.toBeNull();
  });

  it('a retired or unknown department is refused with the valid values', async () => {
    const svc = new OrgOptionsService(makeRepo());
    await expect(svc.assertDepartment(ORG, 'Legal')).rejects.toThrow(/Department must be one of: Sales, HR/);
    await expect(svc.assertDepartment(ORG, 'Nowhere')).rejects.toBeInstanceOf(OptionNotOfferedError);
  });

  it('assertLocation returns the entry; assertJobLevel still returns the name', async () => {
    const svc = new OrgOptionsService(makeRepo());
    await expect(svc.assertLocation(ORG, 'pune')).resolves.toEqual({ id: 10, name: 'Pune' });
    await expect(svc.assertJobLevel(ORG, 'senior')).resolves.toBe('Senior');
  });

  it('optionCheckers resolves all three lists once and applies the same rule', async () => {
    const repo = makeRepo();
    const check = await new OrgOptionsService(repo).optionCheckers(ORG);
    expect(check.department('hr')).toEqual({ id: 2, name: 'HR' });
    expect(check.location('PUNE')).toEqual({ id: 10, name: 'Pune' });
    expect(check.jobLevel('Senior')).toBe('Senior');
    expect(() => check.department('Legal')).toThrow(OptionNotOfferedError);
    expect(repo.listDepartments).toHaveBeenCalledTimes(1);
  });

  it('a new tenant is seeded with the default departments', async () => {
    const repo = makeRepo();
    await new OrgOptionsService(repo).seedDefaults(ORG);
    expect(repo.seedDepartments).toHaveBeenCalledWith(ORG, DEFAULT_DEPARTMENTS);
    expect(DEFAULT_DEPARTMENTS).toEqual(expect.arrayContaining(['Sales', 'Technology']));
  });
});
