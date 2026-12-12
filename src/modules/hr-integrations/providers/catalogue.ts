/**
 * The HR system catalogue (owner, 2026-12-12): every HR system Spectra
 * connects to, how far each is proven, and the ready-made field mapping each
 * one gets on connect. Every organization on the same HR system receives the
 * same standard fields, so the mapping is fixed in the connector (its
 * `template`) and reviewed like code; custom fields (a company's own job
 * level or grade) are matched once per company by the AI or the admin.
 *
 * Mappings were taken from real API answers of each system (field names only)
 * and approved by the owner on 2026-12-12. Every system can be connected by
 * API or by uploading an export file. `ready_sample`: built and tested with
 * recorded sample answers; becomes `ready` after a first live connection.
 * ActiveCampaign is not listed: a marketing tool, not an HR system.
 */
import { HR_PROVIDERS } from './index';
import type { HrProviderId } from './types';

export type HrCatalogueStatus = 'ready' | 'ready_sample';

export interface HrCatalogueEntry {
  id: HrProviderId;
  name: string;
  status: HrCatalogueStatus;
  /** One plain line shown on the card. */
  note: string;
  /** Spectra field -> the HR field(s) it comes from, best first. Empty = none. */
  preset: Record<string, string[]>;
  /** Spectra fields that are a per-company custom field in this system. */
  custom: string[];
  /** Where the value comes from a separate list in this system. */
  lookups: Record<string, string>;
  /** How to get an export file from this system. */
  exportHelp: string;
}

const EXTRA: Record<HrProviderId, { status: HrCatalogueStatus; note: string; lookups?: Record<string, string> }> = {
  bamboohr: { status: 'ready', note: 'Connect with your company subdomain and an API key, or upload a report export.' },
  breathe: { status: 'ready', note: 'Connect with an API key (live or sandbox), or upload an employee report.' },
  workable: { status: 'ready', note: 'Connect with your subdomain and an API access token, or upload a people export.' },
  zoho_people: { status: 'ready_sample', note: 'Connect with a Zoho Self Client (client ID, secret and refresh token) in your Zoho region, or upload an employee export.' },
  factorialhr: { status: 'ready_sample', note: 'Connect with an API key, or upload an employee export. Teams and locations come from their own lists.', lookups: { department: 'teams', location: 'locations' } },
  bitrix24: { status: 'ready_sample', note: 'Connect with an inbound webhook address, or upload an employee export. Department names come from the department list.', lookups: { department: 'departments' } },
};

/** Every HR system, in the order shown. */
export function hrCatalogue(): HrCatalogueEntry[] {
  return Object.values(HR_PROVIDERS).map((p) => ({
    id: p.id,
    name: p.name,
    status: EXTRA[p.id].status,
    note: EXTRA[p.id].note,
    preset: p.template,
    custom: (p.template.job_level ?? []).length ? [] : ['job_level'],
    lookups: EXTRA[p.id].lookups ?? {},
    exportHelp: p.exportHelp,
  }));
}
