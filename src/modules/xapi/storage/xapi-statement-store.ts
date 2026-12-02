/**
 * Where the RAW xAPI statement lives (owner decision R1, 2026-12-02): one JSON
 * object per statement in Cloudflare R2, key
 * `xapi/<organization_id>/<yyyy>/<mm>/<statement-id>.json`. Postgres keeps only
 * the index row. The driver is injectable so the e2e suite (no R2) runs with a
 * file store, and a unit test can make it throw to exercise the pending path.
 */
export const XAPI_STATEMENT_STORE = Symbol('XAPI_STATEMENT_STORE');

export interface XapiStatementStore {
  /** Write one statement. Throws when storage is unavailable (the caller keeps it pending). */
  put(key: string, statement: Record<string, unknown>): Promise<void>;
  /** Read one statement, or null when the object does not exist. Throws when storage is unreachable. */
  get(key: string): Promise<Record<string, unknown> | null>;
  /** Best-effort delete (retention). Never throws. */
  delete(key: string): Promise<void>;
}

/** The object key for a statement, dated by when Spectra received it. */
export function statementKey(organizationId: number, statementId: string, receivedAt: Date = new Date()): string {
  const yyyy = String(receivedAt.getUTCFullYear());
  const mm = String(receivedAt.getUTCMonth() + 1).padStart(2, '0');
  return `xapi/${organizationId}/${yyyy}/${mm}/${statementId.toLowerCase()}.json`;
}

/** A key this module wrote, and nothing else (a guard for the file driver and deletes). */
export const STATEMENT_KEY = /^xapi\/\d+\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.json$/;
