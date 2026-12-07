import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { UpdateOrgSettingsDto } from './org-settings.dto';

async function errorsFor(value: unknown) {
  const dto = plainToInstance(UpdateOrgSettingsDto, { linkedin_page_id: value });
  return (await validate(dto)).filter((e) => e.property === 'linkedin_page_id');
}

describe('UpdateOrgSettingsDto.linkedin_page_id (0081)', () => {
  it('accepts a numeric LinkedIn Company Page ID', async () => {
    expect(await errorsFor('1234567')).toHaveLength(0);
  });
  it('accepts null and an empty string, which clear it', async () => {
    expect(await errorsFor(null)).toHaveLength(0);
    const dto = plainToInstance(UpdateOrgSettingsDto, { linkedin_page_id: '  ' });
    expect(dto.linkedin_page_id).toBeNull();
  });
  it('refuses anything that is not digits', async () => {
    expect(await errorsFor('lumen-works')).toHaveLength(1);
    expect(await errorsFor('123 456')).toHaveLength(1);
  });
});

describe('UpdateOrgSettingsDto.yearly_hours_goal (0099)', () => {
  const errs = async (value: unknown) =>
    (await validate(plainToInstance(UpdateOrgSettingsDto, { yearly_hours_goal: value })))
      .filter((e) => e.property === 'yearly_hours_goal');
  it('accepts whole hours in range, and null to clear', async () => {
    expect(await errs(120)).toHaveLength(0);
    expect(await errs(2000)).toHaveLength(0);
    expect(await errs(null)).toHaveLength(0);
  });
  it('refuses zero, fractions, over the cap and text', async () => {
    expect(await errs(0)).toHaveLength(1);
    expect(await errs(12.5)).toHaveLength(1);
    expect(await errs(2001)).toHaveLength(1);
    expect(await errs('120')).toHaveLength(1);
  });
});
