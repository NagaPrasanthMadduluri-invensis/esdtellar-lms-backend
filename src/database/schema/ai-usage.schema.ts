import {
  bigserial,
  date,
  index,
  integer,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { organizations } from './organizations.schema';
import { users } from './users.schema';

/**
 * Every model call's token use and cost, as OpenRouter reports it (0124).
 *
 * ACTIVITY (`orgScope`). Written best-effort by `AiClientService` after a
 * call that names a `usage` context; never read back into a prompt. Holds no
 * prompt or output text, only counts, so it is safe to keep for cost review.
 * `user_id` is the learner/admin the call served (null for org-level work).
 */
export const aiUsageLedger = pgTable(
  'ai_usage_ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** What the call was for: tutor, learner_insights, admin_insights, hr_matching, ... */
    feature: text('feature').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    /** US dollars as OpenRouter reports them; 0 when the response carried no cost. */
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull().default('0'),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('ai_usage_ledger_org_feature_time').on(
      table.organizationId,
      table.feature,
      table.createdAt,
    ),
  ],
);

/**
 * The AI tutor's per-learner daily counter (0124). One row per learner per
 * India day. Lives in the database, not the in-memory rate limiter, so the
 * daily cap holds across restarts and across several API processes.
 */
export const aiTutorUsage = pgTable(
  'ai_tutor_usage',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** India calendar day (YYYY-MM-DD). */
    day: date('day', { mode: 'string' }).notNull(),
    messages: integer('messages').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [uniqueIndex('ai_tutor_usage_user_day').on(table.userId, table.day)],
);
