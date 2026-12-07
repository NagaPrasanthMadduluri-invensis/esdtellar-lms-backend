import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { users } from './users.schema';

/**
 * Editable Scoring Rules (0095). All three tables are ACTIVITY-style config
 * owned by one tenant: `organization_id` is a plain integer (as on the other
 * activity tables) and every read is `orgScope`, never `contentScope`.
 *
 * `scoring_rule_sets` is VERSIONED, not edited in place. Points are
 * forward-only, so an event is priced by the version in force at its
 * `earned_at`; an organization with no row is paid the defaults in
 * `modules/leaderboard/points.ts`.
 */
export const scoringRuleSets = pgTable(
  'scoring_rule_sets',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull(),
    version: integer('version').notNull(),
    // rule key -> whole points (0..1000)
    ruleValues: jsonb('rule_values').notNull(),
    // rule key -> boolean
    ruleEnabled: jsonb('rule_enabled').notNull(),
    gamificationEnabled: boolean('gamification_enabled').notNull().default(true),
    // 'save' | 'reset' | 'launch' (the one 0095 wrote per existing org)
    source: text('source').notNull(),
    effectiveFrom: timestamp('effective_from', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    savedBy: integer('saved_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('scoring_rule_sets_org_version_key').on(table.organizationId, table.version),
    index('idx_scoring_rule_sets_org_from').on(table.organizationId, table.effectiveFrom),
  ],
);

/** A row existing means the organization's rules are locked; unlock deletes it. */
export const scoringLocks = pgTable('scoring_locks', {
  organizationId: integer('organization_id').primaryKey(),
  lockedBy: integer('locked_by').references(() => users.id, { onDelete: 'set null' }),
  lockedAt: timestamp('locked_at', { mode: 'string', withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * An admin's manual award or removal. `delta` is signed and never zero. An
 * undo is a second row with the opposite delta and `reverses_id` set; the
 * partial unique index allows one undo per adjustment.
 */
export const pointAdjustments = pgTable(
  'point_adjustments',
  {
    id: serial('id').primaryKey(),
    // URL-exposed (undo route), so a non-sequential id (§10.34).
    publicId: uuid('public_id').notNull().defaultRandom(),
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    delta: integer('delta').notNull(),
    // 'add' | 'set' | 'undo'
    mode: text('mode').notNull(),
    reason: text('reason').notNull(),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    reversesId: integer('reverses_id').references((): AnyPgColumn => pointAdjustments.id),
  },
  (table) => [
    check('point_adjustments_delta_nonzero', sql`${table.delta} <> 0`),
    check('point_adjustments_mode_check', sql`${table.mode} IN ('add', 'set', 'undo')`),
    check(
      'point_adjustments_reason_len',
      sql`char_length(${table.reason}) BETWEEN 1 AND 200`,
    ),
    uniqueIndex('point_adjustments_public_id_key').on(table.publicId),
    index('idx_point_adjustments_org_user').on(
      table.organizationId,
      table.userId,
      table.createdAt,
    ),
    index('idx_point_adjustments_org_created').on(table.organizationId, table.createdAt.desc()),
    uniqueIndex('point_adjustments_reverses_key')
      .on(table.reversesId)
      .where(sql`${table.reversesId} IS NOT NULL`),
  ],
);

export type ScoringRuleSetRow = typeof scoringRuleSets.$inferSelect;
export type PointAdjustmentRow = typeof pointAdjustments.$inferSelect;
