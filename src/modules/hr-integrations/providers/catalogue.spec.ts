import { bamboohr } from './bamboohr';
import { hrCatalogue } from './catalogue';
import { isSensitive, keepOnly, keptPaths } from '../hr-mapping';

describe('HR system catalogue (owner-approved mappings, 2026-12-12)', () => {
  const byId = Object.fromEntries(hrCatalogue().map((e) => [e.id, e]));

  it('lists all six systems: three proven live, three tested with sample data; ActiveCampaign is not an HR system', () => {
    expect(hrCatalogue().map((e) => [e.id, e.status])).toEqual([
      ['bamboohr', 'ready'], ['breathe', 'ready'], ['workable', 'ready'],
      ['zoho_people', 'ready_sample'], ['factorialhr', 'ready_sample'], ['bitrix24', 'ready_sample'],
    ]);
    expect(byId.active_campaign).toBeUndefined();
    expect(byId.factorialhr.lookups).toEqual({ department: 'teams', location: 'locations' });
  });

  it('carries the approved field for each Spectra field', () => {
    const first = (id: string, key: string) => byId[id].preset[key]?.[0] ?? null;
    expect(first('bamboohr', 'job_role')).toBe('jobTitle');
    expect(first('breathe', 'location')).toBe('location.name');
    expect(first('workable', 'status')).toBe('state');
    expect(first('zoho_people', 'job_role')).toBe('Designation');
    expect(first('zoho_people', 'manager')).toBe('Reporting_To.ID');
    expect(first('bitrix24', 'first_name')).toBe('NAME');
    // Never a worker type or access role as the job role.
    for (const e of hrCatalogue()) expect(e.preset.job_role ?? []).not.toEqual(expect.arrayContaining(['person_type', 'Role']));
    expect(byId.bamboohr.custom).toEqual(['job_level']);
  });
});

describe('data minimisation', () => {
  it('never reads personal data, whatever part of the field name holds it', () => {
    for (const p of ['Date_of_birth', 'Age', 'Gender', 'Marital_status', 'Present_Address.childValues.CITY', 'Mobile', 'workPhone', 'mobilePhone',
      'tabularSections.Dependent Details[]', 'tabularSections.Education Details[]', 'facebook', 'linkedIn', 'remuneration_currency.id', 'bank.iban', 'photoUrl']) {
      expect([p, isSensitive(p)]).toEqual([p, true]);
    }
    // Workable's employment status is `state`: kept.
    for (const p of ['state', 'Designation', 'Department', 'Work_location', 'Reporting_To.ID', 'jobTitle', 'location.name', 'EmailID']) {
      expect([p, isSensitive(p)]).toEqual([p, false]);
    }
  });

  it('keeps only the mapped fields and the ones chosen', () => {
    const keep = keptPaths(bamboohr, { job_level: 'customLevel' }, ['aiPicked']);
    const [r] = keepOnly([{ id: '1', data: { firstName: 'A', jobTitle: 'X', customLevel: 'L2', aiPicked: 1, hireDate: '2020-01-01', division: 'North' } }], keep);
    expect(Object.keys(r.data).sort()).toEqual(['aiPicked', 'customLevel', 'firstName', 'jobTitle']);
  });
});
