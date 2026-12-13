import { date, integer, pgTable, primaryKey, timestamp } from 'drizzle-orm/pg-core';

import { organizations } from './organizations.schema';

/**
 * Daily dashboard figures per organization (0127). Written by the worker each
 * night; read back as the Analytics series for completion rate, in progress
 * and overdue, which have no history of their own.
 */
export const orgKpiSnapshots = pgTable(
  'org_kpi_snapshots',
  {
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    totalLearners: integer('total_learners').notNull(),
    completionRate: integer('completion_rate').notNull(),
    inProgress: integer('in_progress').notNull(),
    overdue: integer('overdue').notNull(),
    recordedAt: timestamp('recorded_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.day] })],
);
