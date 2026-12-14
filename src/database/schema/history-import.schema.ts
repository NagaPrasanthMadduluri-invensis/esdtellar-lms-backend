import {
  bigserial,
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
} from 'drizzle-orm/pg-core';

import { organizations } from './organizations.schema';
import { users } from './users.schema';

/**
 * Learning history import (0128). Mirrors the live DDL in the migration; the
 * module itself writes raw SQL. A batch is one upload; its rows are the parsed
 * lines staged between the preview and the commit (deleted afterwards, D8).
 */
export const historyImportBatches = pgTable(
  'history_import_batches',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    committedBy: integer('committed_by').references(() => users.id, { onDelete: 'set null' }),
    sourceName: text('source_name').notNull(),
    fileName: text('file_name').notNull(),
    defaultHours: numeric('default_hours', { precision: 6, scale: 2 }).notNull().default('0'),
    dateFormat: text('date_format').notNull().default('DMY'),
    status: text('status').notNull().default('previewed'),
    counts: jsonb('counts').notNull().default({}),
    columns: jsonb('columns').notNull().default({}),
    progressTotal: integer('progress_total').notNull().default(0),
    progressDone: integer('progress_done').notNull().default(0),
    resultCreated: integer('result_created'),
    resultUpdated: integer('result_updated'),
    resultUnchanged: integer('result_unchanged'),
    resultFailed: integer('result_failed'),
    undoneCount: integer('undone_count'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    committedAt: timestamp('committed_at', { mode: 'string', withTimezone: true }),
    finishedAt: timestamp('finished_at', { mode: 'string', withTimezone: true }),
    undoUntil: timestamp('undo_until', { mode: 'string', withTimezone: true }),
    undoneAt: timestamp('undone_at', { mode: 'string', withTimezone: true }),
    discardedAt: timestamp('discarded_at', { mode: 'string', withTimezone: true }),
  },
  (t) => [index('idx_history_import_batches_org').on(t.organizationId, t.createdAt)],
);

export const historyImportRows = pgTable(
  'history_import_rows',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    batchId: integer('batch_id').notNull().references(() => historyImportBatches.id, { onDelete: 'cascade' }),
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    rowNo: integer('row_no').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    email: text('email'),
    employeeId: text('employee_id'),
    course: text('course'),
    completedOn: date('completed_on', { mode: 'string' }),
    hours: numeric('hours', { precision: 6, scale: 2 }),
    score: numeric('score', { precision: 5, scale: 2 }),
    provider: text('provider'),
    certificateNumber: text('certificate_number'),
    certificateExpiry: date('certificate_expiry', { mode: 'string' }),
    activityKey: text('activity_key'),
    raw: jsonb('raw').notNull().default({}),
    outcome: text('outcome').notNull(),
    reason: text('reason'),
    done: boolean('done').notNull().default(false),
    result: text('result'),
    completionId: integer('completion_id'),
  },
  (t) => [unique().on(t.batchId, t.rowNo), index('idx_history_import_rows_user').on(t.userId)],
);
