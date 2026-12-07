import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { orgScope, type OrgScope } from '@/database/org-scope';
import { pointEventsSql } from '@/modules/leaderboard/point-events.sql';

export interface AdjustmentRow {
  id: number;
  public_id: string;
  user_id: number;
  learner_first: string | null;
  learner_last: string | null;
  delta: number;
  mode: 'add' | 'set' | 'undo';
  reason: string;
  created_at: string;
  created_by: number | null;
  creator_first: string | null;
  creator_last: string | null;
  reverses_public_id: string | null;
  reversed: boolean;
}

export type GuardedInsert =
  | { kind: 'ok'; id: number; total: number }
  | { kind: 'belowZero' }
  | { kind: 'sameTotal' }
  | { kind: 'alreadyReversed' };

export interface NewAdjustment {
  userId: number;
  mode: 'add' | 'set' | 'undo';
  /** `add`: the signed change. `set`: the target total. `undo`: the opposite delta. */
  value: number;
  reason: string;
  createdBy: number;
  reversesId?: number;
}

/** First key of the two-int advisory lock; sessions.repository uses 7401. */
const SCORING_LOCK_KEY = 7402;

const ADJUSTMENT_SELECT = sql`
  SELECT pa.id, pa.public_id, pa.user_id,
         lu.first_name AS learner_first, lu.last_name AS learner_last,
         pa.delta, pa.mode, pa.reason, pa.created_at, pa.created_by,
         cu.first_name AS creator_first, cu.last_name AS creator_last,
         rv.public_id AS reverses_public_id,
         EXISTS (SELECT 1 FROM point_adjustments x WHERE x.reverses_id = pa.id) AS reversed
  FROM point_adjustments pa
  JOIN users lu ON lu.id = pa.user_id
  LEFT JOIN users cu ON cu.id = pa.created_by
  LEFT JOIN point_adjustments rv ON rv.id = pa.reverses_id
`;

/** 23505 is Postgres' unique_violation; newer drivers wrap it in `cause`. */
function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

/**
 * Scoring rules, the lock and manual point adjustments (0095). Every read is
 * `orgScope`: these are ACTIVITY-style config owned by one tenant. Never
 * throws an HTTP exception; the service maps the result variants to 4xx.
 */
@Injectable()
export class ScoringRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * Writes the next version. The number is allocated in the statement, so two
   * simultaneous saves cannot both take it; the loser gets `null` from the
   * unique index and the service tells the admin to reload.
   */
  async insertVersion(
    scope: OrgScope,
    input: {
      ruleValues: Record<string, number>;
      ruleEnabled: Record<string, boolean>;
      gamificationEnabled: boolean;
      source: 'save' | 'reset';
      savedBy: number;
    },
  ): Promise<number | null> {
    try {
      const rows = await this.db.all<{ version: number }>(sql`
        INSERT INTO scoring_rule_sets
          (organization_id, version, rule_values, rule_enabled,
           gamification_enabled, source, saved_by)
        SELECT ${scope.organizationId},
               COALESCE(MAX(version), 0) + 1,
               ${JSON.stringify(input.ruleValues)}::jsonb,
               ${JSON.stringify(input.ruleEnabled)}::jsonb,
               ${input.gamificationEnabled}, ${input.source}, ${input.savedBy}
        FROM scoring_rule_sets
        WHERE organization_id = ${scope.organizationId}
        RETURNING version
      `);
      return Number(rows[0].version);
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  /** Locks the rules. Null when they were already locked. */
  async lock(scope: OrgScope, userId: number): Promise<boolean> {
    const rows = await this.db.all(sql`
      INSERT INTO scoring_locks (organization_id, locked_by)
      VALUES (${scope.organizationId}, ${userId})
      ON CONFLICT (organization_id) DO NOTHING
      RETURNING organization_id
    `);
    return rows.length > 0;
  }

  /** Unlocks. False when they were not locked. */
  async unlock(scope: OrgScope): Promise<boolean> {
    const rows = await this.db.all(sql`
      DELETE FROM scoring_locks
      WHERE organization_id = ${scope.organizationId}
      RETURNING organization_id
    `);
    return rows.length > 0;
  }

  /** Every active learner, for the "rules updated" bell. One query. */
  async activeLearnerIds(scope: OrgScope): Promise<number[]> {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT u.id FROM users u
      WHERE u.role = 'learner' AND u.is_active = 1 AND ${orgScope('u', scope)}
    `);
    return rows.map((r) => Number(r.id));
  }

  /** A learner of THIS organization, or null (another org's user is null too). */
  async findLearner(
    scope: OrgScope,
    userId: number,
  ): Promise<{ id: number; isActive: boolean; name: string } | null> {
    const rows = await this.db.all<{
      id: number;
      is_active: number;
      first_name: string;
      last_name: string;
    }>(sql`
      SELECT u.id, u.is_active, u.first_name, u.last_name FROM users u
      WHERE u.id = ${userId} AND u.role = 'learner' AND ${orgScope('u', scope)}
    `);
    const row = rows[0];
    if (!row) return null;
    return {
      id: Number(row.id),
      isActive: Number(row.is_active) === 1,
      name: `${row.first_name} ${row.last_name}`.trim(),
    };
  }

  /**
   * Inserts an adjustment inside ONE transaction that first takes an advisory
   * lock on (organization, learner), keyed in the scoring namespace
   * (`SCORING_LOCK_KEY`, distinct from sessions' 7401), so two admins adjusting the same person
   * cannot both pass the floor check on the same total. The total is the same
   * SUM the board uses (`pointEventsSql`). A `set` computes its delta here,
   * against the total read under the lock.
   */
  async insertGuarded(scope: OrgScope, input: NewAdjustment): Promise<GuardedInsert> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${SCORING_LOCK_KEY}::int, hashtext(${`${scope.organizationId}:${input.userId}`}))`,
        );
        const totals = await tx.execute(sql`
          SELECT COALESCE(SUM(ev.points), 0)::int AS total
          FROM ${pointEventsSql(scope, input.userId)} ev
        `);
        const total = Number((totals.rows[0] as { total: number }).total);
        const delta = input.mode === 'set' ? input.value - total : input.value;

        if (delta === 0) return { kind: 'sameTotal' } as const;
        if (total + delta < 0) return { kind: 'belowZero' } as const;

        const inserted = await tx.execute(sql`
          INSERT INTO point_adjustments
            (organization_id, user_id, delta, mode, reason, created_by, reverses_id)
          VALUES (${scope.organizationId}, ${input.userId}, ${delta}, ${input.mode},
                  ${input.reason}, ${input.createdBy}, ${input.reversesId ?? null})
          RETURNING id
        `);
        return {
          kind: 'ok',
          id: Number((inserted.rows[0] as { id: number }).id),
          total: total + delta,
        } as const;
      });
    } catch (error) {
      if (isUniqueViolation(error)) return { kind: 'alreadyReversed' };
      throw error;
    }
  }

  async findAdjustmentById(scope: OrgScope, id: number): Promise<AdjustmentRow | null> {
    const rows = await this.db.all<AdjustmentRow>(sql`
      ${ADJUSTMENT_SELECT}
      WHERE pa.id = ${id} AND ${orgScope('pa', scope)}
    `);
    return rows[0] ?? null;
  }

  async findAdjustmentByPublicId(scope: OrgScope, publicId: string): Promise<AdjustmentRow | null> {
    const rows = await this.db.all<AdjustmentRow>(sql`
      ${ADJUSTMENT_SELECT}
      WHERE pa.public_id = ${publicId}::uuid AND ${orgScope('pa', scope)}
    `);
    return rows[0] ?? null;
  }

  async listAdjustments(
    scope: OrgScope,
    opts: { limit: number; offset: number; userId?: number },
  ): Promise<{ rows: AdjustmentRow[]; total: number }> {
    const forUser = opts.userId === undefined ? sql`` : sql`AND pa.user_id = ${opts.userId}`;
    const [rows, counts] = await Promise.all([
      this.db.all<AdjustmentRow>(sql`
        ${ADJUSTMENT_SELECT}
        WHERE ${orgScope('pa', scope)} ${forUser}
        ORDER BY pa.created_at DESC, pa.id DESC
        LIMIT ${opts.limit} OFFSET ${opts.offset}
      `),
      this.db.all<{ total: number }>(sql`
        SELECT COUNT(*)::int AS total FROM point_adjustments pa
        WHERE ${orgScope('pa', scope)} ${forUser}
      `),
    ]);
    return { rows, total: Number(counts[0]?.total ?? 0) };
  }
}
