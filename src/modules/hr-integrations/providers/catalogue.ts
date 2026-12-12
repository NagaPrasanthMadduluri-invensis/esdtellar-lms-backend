/**
 * The HR system catalogue (owner, 2026-12-12): which HR systems Spectra knows,
 * how far each is built, and the ready-made field mapping each one gets on
 * connect. Every organization on the same HR system receives the same standard
 * fields, so these mappings are fixed here and reviewed like code; custom
 * fields (a company's own job level or grade) are still matched once per
 * company by the AI or the admin.
 *
 * The mappings were taken from real API answers of each system (field names
 * only, never values) and approved by the owner on 2026-12-12. ActiveCampaign
 * was left out: a marketing tool, not an HR system.
 */
import { HR_PROVIDERS } from './index';

export type HrCatalogueStatus = 'ready' | 'coming_soon';

export interface HrCatalogueEntry {
  id: string;
  name: string;
  status: HrCatalogueStatus;
  /** How an admin connects it. */
  connect: 'api_key' | 'sign_in';
  /** One plain line shown on the card. */
  note: string;
  /** Spectra field -> the HR field(s) it comes from, best first. Empty = none. */
  preset: Record<string, string[]>;
  /** Spectra fields that are a per-company custom field in this system. */
  custom?: string[];
  /** Where the value needs an extra lookup in this system. */
  lookups?: Record<string, string>;
}

const COMING_SOON: HrCatalogueEntry[] = [
  {
    id: 'zoho_people',
    name: 'Zoho People',
    status: 'coming_soon',
    connect: 'sign_in',
    note: 'Connects with "Sign in with Zoho" (no API key), in your Zoho region.',
    preset: {
      first_name: ['FirstName'], last_name: ['LastName'], email: ['EmailID'], employee_id: ['EmployeeID'],
      department: ['Department'], location: ['Work_location'], job_level: [], job_role: ['Designation'],
      manager: ['Reporting_To.ID'], status: ['Employeestatus'],
    },
    custom: ['job_level'],
  },
  {
    id: 'factorialhr',
    name: 'Factorial HR',
    status: 'coming_soon',
    connect: 'api_key',
    note: 'Job titles, teams and locations come from separate Factorial lists.',
    preset: {
      first_name: ['first_name'], last_name: ['last_name'], email: ['email'], employee_id: ['id'],
      department: ['team.name'], location: ['location.name'], job_level: [], job_role: ['job_position.name'],
      manager: ['manager_id'], status: ['active'],
    },
    lookups: { department: 'teams', location: 'locations', job_role: 'job positions' },
  },
  {
    id: 'bitrix24',
    name: 'Bitrix24',
    status: 'coming_soon',
    connect: 'api_key',
    note: 'Department names come from the Bitrix24 department list.',
    preset: {
      first_name: ['NAME'], last_name: ['LAST_NAME'], email: ['EMAIL'], employee_id: ['ID'],
      department: ['department_name'], location: [], job_level: [], job_role: ['WORK_POSITION'],
      manager: [], status: ['ACTIVE'],
    },
    lookups: { department: 'departments' },
  },
];

/** Every HR system: the built ones (their live mapping) first, then those coming soon. */
export function hrCatalogue(): HrCatalogueEntry[] {
  const ready: HrCatalogueEntry[] = Object.values(HR_PROVIDERS).map((p) => ({
    id: p.id,
    name: p.name,
    status: 'ready',
    connect: 'api_key',
    note: 'Ready-made mapping: connect with an API key.',
    preset: p.template,
    custom: (p.template.job_level ?? []).length ? [] : ['job_level'],
  }));
  return [...ready, ...COMING_SOON];
}
