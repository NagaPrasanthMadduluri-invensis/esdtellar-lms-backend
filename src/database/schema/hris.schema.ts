import { integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * One organization's link to the HRIS Hub (0092). Mirrors the migration; the
 * HRIS repository reads it with raw SQL. `apiKeyEnc` is AES-256-GCM
 * (common/crypto/secret-box) and is never returned to any caller.
 */
export const organizationHrisConnections = pgTable('organization_hris_connections', {
  organizationId: integer('organization_id').primaryKey(),
  hubCompanyId: text('hub_company_id').notNull(),
  hubCompanyName: text('hub_company_name'),
  apiKeyEnc: text('api_key_enc').notNull(),
  apiKeyLast4: text('api_key_last4').notNull(),
  lastSyncedAt: timestamp('last_synced_at', { mode: 'string', withTimezone: true }),
  lastSyncSummary: jsonb('last_sync_summary'),
  createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
});
