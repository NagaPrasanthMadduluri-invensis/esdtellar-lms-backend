import { integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * One organization's HR system connection (0120). Mirrors the migration; the
 * repository reads it with raw SQL. `credentialsEnc` and `stagedEnc` are
 * AES-256-GCM (common/crypto/secret-box) and are never returned to a caller.
 */
export const organizationHrConnections = pgTable('organization_hr_connections', {
  organizationId: integer('organization_id').primaryKey(),
  provider: text('provider').notNull(),
  source: text('source').notNull().default('api'),
  credentialsEnc: text('credentials_enc').notNull(),
  config: jsonb('config').notNull(),
  keyLast4: text('key_last4').notNull(),
  accountName: text('account_name'),
  connectedSummary: text('connected_summary'),
  fetchState: text('fetch_state').notNull(),
  fetchError: jsonb('fetch_error'),
  fetchStartedAt: timestamp('fetch_started_at', { mode: 'string', withTimezone: true }),
  stagedEnc: text('staged_enc'),
  stagedCount: integer('staged_count'),
  stagedAt: timestamp('staged_at', { mode: 'string', withTimezone: true }),
  fieldCatalogue: jsonb('field_catalogue'),
  fieldMatches: jsonb('field_matches').notNull(),
  valueMatches: jsonb('value_matches').notNull(),
  aiMatches: jsonb('ai_matches'),
  lastImportAt: timestamp('last_import_at', { mode: 'string', withTimezone: true }),
  lastImportSummary: jsonb('last_import_summary'),
  createdBy: integer('created_by'),
  createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
});
