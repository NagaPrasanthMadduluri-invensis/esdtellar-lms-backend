import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

import { organizations } from './organizations.schema';
import { users } from './users.schema';

/**
 * xAPI receive (0090): Spectra LMS as a Learning Record Store for outside
 * providers such as LinkedIn Learning. Mirrors the live DDL in the migration.
 */

/** One named connection per provider per organisation. The secret is hashed. */
export const xapiConnections = pgTable(
  'xapi_connections',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    clientId: text('client_id').notNull().unique(),
    secretHash: text('secret_hash').notNull(),
    defaultHours: numeric('default_hours', { precision: 6, scale: 2 }),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { mode: 'string', withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { mode: 'string', withTimezone: true }),
  },
  (t) => [index('idx_xapi_connections_org').on(t.organizationId)],
);

/** A completed or passed statement for a matched learner. */
export const externalCompletions = pgTable(
  'external_completions',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** NULL for an imported row (0132); the CHECK keeps an xAPI row tied to its connection. */
    connectionId: integer('connection_id').references(() => xapiConnections.id, { onDelete: 'cascade' }),
    /** xAPI: the activity IRI. Import (0132): the key `import:<provider+title hash>:<day>`. */
    activityId: text('activity_id').notNull(),
    title: text('title').notNull(),
    providerName: text('provider_name').notNull(),
    completedAt: timestamp('completed_at', { mode: 'string', withTimezone: true }).notNull(),
    hours: numeric('hours', { precision: 6, scale: 2 }).notNull().default('0'),
    score: numeric('score', { precision: 5, scale: 2 }),
    passed: boolean('passed'),
    /** 'xapi' or 'import' (0132). */
    source: text('source').notNull().default('xapi'),
    /** The history import batch that CREATED this row (0132); Undo deletes by it. */
    importBatchId: integer('import_batch_id'),
    certificateNumber: text('certificate_number'),
    certificateExpiry: date('certificate_expiry', { mode: 'string' }),
    /** The companion course carrying the hours; FK in courses.xapi_completion_id. */
    courseId: integer('course_id'),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.organizationId, t.userId, t.connectionId, t.activityId),
    index('idx_external_completions_org_user').on(t.organizationId, t.userId),
  ],
);

/**
 * An index row per statement received, with what Spectra did with it. The raw
 * JSON is in R2 at `r2Key` (decision R1); `rawPending` holds it only while R2
 * was unavailable, until it is uploaded (decision R2).
 */
export const xapiStatements = pgTable(
  'xapi_statements',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** Null for a statement from a launched xAPI package (0091), which names the launch instead. */
    connectionId: integer('connection_id').references(() => xapiConnections.id, { onDelete: 'cascade' }),
    launchId: integer('launch_id'),
    packageId: integer('package_id'),
    statementId: uuid('statement_id').notNull(),
    verbId: text('verb_id').notNull(),
    activityId: text('activity_id').notNull(),
    activityName: text('activity_name'),
    actorEmail: text('actor_email'),
    r2Key: text('r2_key').notNull(),
    rawPending: jsonb('raw_pending'),
    receivedAt: timestamp('received_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
    /** matched | unmatched | ignored | discarded */
    outcome: text('outcome').notNull().default('ignored'),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    externalCompletionId: integer('external_completion_id').references(() => externalCompletions.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    unique().on(t.organizationId, t.statementId),
    index('idx_xapi_statements_org_outcome').on(t.organizationId, t.outcome, t.receivedAt),
    index('idx_xapi_statements_received').on(t.receivedAt),
  ],
);

/** One launch of an xAPI package with its per-launch credential (0091). */
export const xapiLaunches = pgTable(
  'xapi_launches',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id').notNull(),
    packageId: integer('package_id').notNull(),
    registration: uuid('registration').notNull().unique(),
    secretHash: text('secret_hash').notNull(),
    fetchHash: text('fetch_hash'),
    fetchUsedAt: timestamp('fetch_used_at', { mode: 'string', withTimezone: true }),
    expiresAt: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_xapi_launches_org_user_pkg').on(t.organizationId, t.userId, t.packageId),
    index('idx_xapi_launches_expires').on(t.expiresAt),
  ],
);

/** xAPI State API documents per learner + package (0091). */
export const xapiState = pgTable(
  'xapi_state',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id').notNull(),
    packageId: integer('package_id').notNull(),
    activityId: text('activity_id').notNull(),
    registration: text('registration').notNull().default(''),
    stateId: text('state_id').notNull(),
    content: text('content').notNull(),
    contentType: text('content_type').notNull().default('application/octet-stream'),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.organizationId, t.userId, t.packageId, t.activityId, t.registration, t.stateId)],
);
