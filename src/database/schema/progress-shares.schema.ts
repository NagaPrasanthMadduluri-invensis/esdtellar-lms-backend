import {
  date,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { organizations } from './organizations.schema';
import { users } from './users.schema';

/**
 * A learner's My progress for one date range, shared with their manager
 * (0100).
 *
 * The row grants nothing on its own: whoever opens it must be the learner's
 * CURRENT manager (`users.manager_id`) or an admin with `view_employees`,
 * checked by the service on every read. `manager_id` is who it was SENT to,
 * kept for the share JSON and the trail.
 *
 * One ACTIVE share per learner is a partial unique index declared in
 * migration 0100 only (like `idx_notifications_unread`). `expired` is not a
 * stored status: it is `status = 'active' AND expires_at <= now()`.
 */
export const progressShares = pgTable(
  'progress_shares',
  {
    id: serial('id').primaryKey(),
    /** What URLs and the API carry; the integer id never leaves the server. */
    publicId: uuid('public_id').notNull().defaultRandom(),
    /** Activity: always the learner's own org. */
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    learnerId: integer('learner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    managerId: integer('manager_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    /** Inclusive India days. */
    rangeFrom: date('range_from', { mode: 'string' }).notNull(),
    rangeTo: date('range_to', { mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    /** created_at + 30 days. */
    expiresAt: timestamp('expires_at', { mode: 'string', withTimezone: true }).notNull(),
    /** `active` or `stopped`. */
    status: text('status').notNull().default('active'),
    stoppedAt: timestamp('stopped_at', { mode: 'string', withTimezone: true }),
  },
  (table) => [
    uniqueIndex('progress_shares_public_id_key').on(table.publicId),
    index('idx_progress_shares_org_learner').on(
      table.organizationId,
      table.learnerId,
      table.createdAt,
    ),
    index('idx_progress_shares_manager').on(table.managerId),
  ],
);
