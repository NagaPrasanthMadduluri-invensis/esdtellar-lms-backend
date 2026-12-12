import { HrError } from './errors';
import type { HrHttp } from './http';

export type HrProviderId = 'bamboohr' | 'breathe' | 'workable' | 'zoho_people' | 'factorialhr' | 'bitrix24';

/** Employment status as the import understands it (hris-plan.ts). */
export type HrStatus = 'ACTIVE' | 'LEAVE' | 'PENDING' | 'INACTIVE';
export const HR_STATUSES: HrStatus[] = ['ACTIVE', 'LEAVE', 'PENDING', 'INACTIVE'];

/** One field the connect form asks for. */
export interface CredentialField {
  key: string;
  label: string;
  help: string;
  secret: boolean;
  required: boolean;
  placeholder?: string;
  options?: { value: string; label: string }[];
}

/** One employee as the HR system sent it (primitives only, empty values dropped). */
export interface HrRecord {
  id: string;
  data: Record<string, unknown>;
}

export interface HrConnectionInput {
  /** Secret values (API key / token), encrypted at rest. */
  credentials: Record<string, string>;
  /** Non-secret settings (subdomain, environment). */
  config: Record<string, string>;
}

export interface HrProvider {
  id: HrProviderId;
  name: string;
  fields: CredentialField[];
  /**
   * Check and tidy what the admin typed. Returns field -> message for
   * anything unusable (422), else the cleaned values.
   */
  normalise(input: Record<string, string>): { ok: true; value: HrConnectionInput } | { ok: false; errors: Record<string, string> };
  /** `base` replaces the provider's own host (end-to-end tests only). */
  client(conn: HrConnectionInput, base?: string): HrHttp;
  /** Prove the key works. `summary` is shown to the admin. */
  test(http: HrHttp, conn: HrConnectionInput): Promise<{ summary: string; accountName: string | null }>;
  /** Every employee the key can see, including people who have left. */
  employees(http: HrHttp, conn: HrConnectionInput): Promise<HrRecord[]>;
  /**
   * Ready-made field matches: LMS field -> HR field paths, first one present
   * in the data wins. The admin can change every one of them.
   */
  template: Record<string, string[]>;
  /** Lower-cased HR status value -> status, for the values the provider documents. */
  statuses: Record<string, HrStatus>;
  /**
   * Employees from an uploaded JSON export: the same shape the system's API
   * answers with (owner 2026-12-12: every HR system can also be uploaded).
   * Throws BAD_RESPONSE when the file holds no employee list.
   */
  fromExport(data: unknown): HrRecord[];
  /** Column names that hold the HR id in a CSV export, best first (else the work email). */
  idKeys: string[];
  /** One plain line: how to get an export file from this system. */
  exportHelp: string;
}

/** Records from a list of employee objects, the HR id read from the first present key. */
export function recordsFrom(rows: Record<string, unknown>[], idKeys: string[]): HrRecord[] {
  return rows.map((r, i) => {
    const key = idKeys.find((k) => r[k] !== undefined && r[k] !== null && String(r[k]).trim() !== '');
    return { id: key ? String(r[key]).trim() : `row-${i + 1}`, data: flattenRecord(r) };
  });
}

/** Keep only primitive, non-empty values, flattening nested objects into dot paths. */
export function flattenRecord(input: Record<string, unknown>, prefix = '', depth = 0, out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(input ?? {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') {
      const s = v.trim();
      if (s !== '' && s.length <= 500) out[key] = s;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[key] = v;
    } else if (typeof v === 'object' && !Array.isArray(v) && depth < 2) {
      flattenRecord(v as Record<string, unknown>, key, depth + 1, out);
    }
  }
  return out;
}

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** "https://acme.bamboohr.com/home" -> "acme". Null when it is not a plain subdomain. */
export function cleanSubdomain(raw: string | undefined, domain: string): string | null {
  const s = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(new RegExp(`\\.${domain.replace(/\./g, '\\.')}.*$`), '')
    .replace(/\/.*$/, '');
  return SUBDOMAIN.test(s) ? s : null;
}

/**
 * The list inside an HR system's answer, whether it is sent bare
 * (`[ {...}, {...} ]`) or wrapped (`{ "employees": [ ... ] }`). An empty
 * answer is an empty list; any other shape is BAD_RESPONSE, never a silent
 * "0 people".
 */
export function listIn<T = Record<string, unknown>>(data: unknown, key: string, provider: string): T[] {
  if (data === null || data === undefined || data === '') return [];
  if (Array.isArray(data)) return data as T[];
  if (typeof data === 'object') {
    const inner = (data as Record<string, unknown>)[key];
    if (Array.isArray(inner)) return inner as T[];
    if (inner === undefined || inner === null) {
      // Some systems wrap once more, e.g. { "data": { "employees": [...] } } or { "data": [...] }.
      const d = (data as Record<string, unknown>).data;
      if (Array.isArray(d)) return d as T[];
      if (d && typeof d === 'object' && Array.isArray((d as Record<string, unknown>)[key])) return (d as Record<string, unknown>)[key] as T[];
    }
  }
  throw new HrError('BAD_RESPONSE', { provider });
}
