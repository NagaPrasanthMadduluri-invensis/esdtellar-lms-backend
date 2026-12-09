import { Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { indiaDayStartSql, indiaTodaySql } from '@/database/india-time';
import { orgScope, type OrgScope } from '@/database/org-scope';

/**
 * Every query over `progress_shares` (0100).
 *
 * Raw SQL, snake_case rows (§10.10), writes included. ACTIVITY, so
 * `orgScope` everywhere: a share belongs to one learner in one tenant.
 *
 * `status` comes back as stored (`active` | `stopped`) beside `expired`,
 * which is worked out by Postgres from `expires_at` on every read, so a share
 * is never open a moment past its expiry for want of a sweep. A row closed at
 * or after its expiry (`stopped_at >= expires_at`, see `createReplacing`) had
 * already expired, so it reads as expired too, never as stopped.
 */

export interface ProgressShareRow {
  id: number;
  public_id: string;
  organization_id: number;
  learner_id: number;
  learner_name: string;
  /** `users.is_active` of the learner, read now (1 active, 0 deactivated). */
  learner_is_active: number;
  /** The learner's CURRENT reporting-line manager, read now. */
  learner_manager_id: number | null;
  manager_id: number | null;
  manager_name: string | null;
  manager_email: string | null;
  range_from: string;
  range_to: string;
  created_at: string;
  expires_at: string;
  status: string;
  stopped_at: string | null;
  expired: boolean;
}

export interface ActiveManagerRow {
  id: number;
  name: string;
  email: string;
}

/** Postgres' unique-violation code. */
const UNIQUE_VIOLATION = '23505';

@Injectable()
export class ProgressSharesRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /** The columns every read returns, so the three callers cannot drift apart. */
  private get columns() {
    return sql`
      ps.id, ps.public_id, ps.organization_id, ps.learner_id,
      TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS learner_name,
      u.is_active AS learner_is_active,
      u.manager_id AS learner_manager_id,
      ps.manager_id,
      TRIM(COALESCE(m.first_name, '') || ' ' || COALESCE(m.last_name, '')) AS manager_name,
      m.email AS manager_email,
      ps.range_from::text AS range_from, ps.range_to::text AS range_to,
      ps.created_at, ps.expires_at, ps.status, ps.stopped_at,
      (
        (ps.status = 'active' AND ps.expires_at <= now())
        OR (ps.status = 'stopped' AND ps.stopped_at >= ps.expires_at)
      ) AS expired
    `;
  }

  private get joins() {
    return sql`
      FROM progress_shares ps
      JOIN users u ON u.id = ps.learner_id
 LEFT JOIN users m ON m.id = ps.manager_id
    `;
  }

  private async findWhere(where: SQL): Promise<ProgressShareRow | null> {
    const rows = await this.db.all<ProgressShareRow>(sql`
      SELECT ${this.columns} ${this.joins}
       WHERE ${where}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * The learner's current manager, when there is one and they are active —
   * the same rule external certifications use, plus the address the share
   * notice is sent to.
   */
  async activeManagerOf(
    scope: OrgScope,
    userId: number,
  ): Promise<ActiveManagerRow | null> {
    const rows = await this.db.all<ActiveManagerRow>(sql`
      SELECT m.id,
             TRIM(COALESCE(m.first_name, '') || ' ' || COALESCE(m.last_name, '')) AS name,
             m.email
        FROM users u
        JOIN users m ON m.id = u.manager_id
       WHERE u.id = ${userId}
         AND ${orgScope('u', scope)}
         AND m.is_active = 1
         AND ${orgScope('m', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * Stops the learner's active share, if any, and creates the new one, in
   * one transaction — so there is never a moment with two active shares or
   * with none when one was asked for. The partial unique index is the
   * backstop: if a concurrent request won the race, the insert fails with a
   * unique violation and the whole transaction is tried once more, which
   * stops that one in turn.
   *
   * A share still `active` but already past `expires_at` must leave `active`
   * too (the partial unique index allows one active row per learner), but it
   * was not stopped: it is closed at its own expiry (`stopped_at =
   * expires_at`), so it keeps reading as expired and its link keeps answering
   * 410 SHARE_EXPIRED, not "stopped sharing". Only a live share is stopped now.
   */
  async createReplacing(
    scope: OrgScope,
    learnerId: number,
    managerId: number,
    from: string,
    to: string,
  ): Promise<{ id: number; replacedIds: number[] }> {
    const attempt = () =>
      this.db.transaction(async (tx) => {
        const q = async <T>(query: SQL): Promise<T[]> =>
          ((await tx.execute(query)) as unknown as { rows: T[] }).rows;
        const replaced = await q<{ id: number; live: boolean }>(sql`
          UPDATE progress_shares ps
             SET status = 'stopped',
                 stopped_at = CASE WHEN ps.expires_at > now() THEN now()
                                   ELSE ps.expires_at END
           WHERE ps.learner_id = ${learnerId} AND ${orgScope('ps', scope)}
             AND ps.status = 'active'
       RETURNING ps.id, (ps.expires_at > now()) AS live
        `);
        const [created] = await q<{ id: number }>(sql`
          INSERT INTO progress_shares
            (organization_id, learner_id, manager_id, range_from, range_to, expires_at)
          VALUES (${scope.organizationId}, ${learnerId}, ${managerId},
                  ${from}::date, ${to}::date, now() + interval '30 days')
          RETURNING id
        `);
        return {
          id: Number(created.id),
          // A share already past its expiry was closed at its expiry above,
          // not stopped; only a live one counts as replaced.
          replacedIds: replaced.filter((r) => r.live).map((r) => Number(r.id)),
        };
      });
    try {
      return await attempt();
    } catch (error) {
      const e = error as { code?: string; cause?: { code?: string } } | null;
      if ((e?.code ?? e?.cause?.code) !== UNIQUE_VIOLATION) throw error;
      return attempt();
    }
  }

  async findById(scope: OrgScope, id: number): Promise<ProgressShareRow | null> {
    return this.findWhere(sql`ps.id = ${id} AND ${orgScope('ps', scope)}`);
  }

  /** By the uuid URLs carry. The caller checks it is a uuid first. */
  async findByPublicId(scope: OrgScope, publicId: string): Promise<ProgressShareRow | null> {
    return this.findWhere(sql`ps.public_id = ${publicId}::uuid AND ${orgScope('ps', scope)}`);
  }

  /** The learner's share that is active and not yet expired, if any. */
  async currentFor(scope: OrgScope, learnerId: number): Promise<ProgressShareRow | null> {
    return this.findWhere(sql`
      ps.learner_id = ${learnerId} AND ${orgScope('ps', scope)}
      AND ps.status = 'active' AND ps.expires_at > now()
    `);
  }

  /** Stops one share. Returns whether it was active (and so changed). */
  async stop(scope: OrgScope, id: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE progress_shares ps
         SET status = 'stopped', stopped_at = now()
       WHERE ps.id = ${id} AND ${orgScope('ps', scope)} AND ps.status = 'active'
   RETURNING ps.id
    `);
    return rows.length > 0;
  }

  /**
   * Whether this viewer's opening of this share is already in today's
   * activity feed (India day), so the feed keeps one row per viewer, per
   * share, per day (lead decision D4). Today's rows only, on the feed's own
   * (organization_id, created_at) index.
   */
  async viewedToday(scope: OrgScope, shareId: number, viewerId: number): Promise<boolean> {
    const rows = await this.db.all<{ one: number }>(sql`
      SELECT 1 AS one
        FROM activity_log al
       WHERE ${orgScope('al', scope)}
         AND al.created_at >= ${indiaDayStartSql(indiaTodaySql())}
         AND al.type = 'progress_share.viewed'
         AND al.subject_type = 'progress_share'
         AND al.subject_id = ${shareId}
         AND al.actor_user_id = ${viewerId}
       LIMIT 1
    `);
    return rows.length > 0;
  }
}
