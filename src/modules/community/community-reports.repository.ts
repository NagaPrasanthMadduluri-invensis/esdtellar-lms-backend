import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { orgScope, type OrgScope } from '@/database/org-scope';

export interface ReportListRow {
  id: number;
  post_id: number;
  post_public_id: string | null;
  reply_id: number | null;
  reason: string;
  details: string | null;
  reporter_id: number | null;
  reporter_name: string | null;
  created_at: string;
  status: string;
  action: string | null;
  resolved_at: string | null;
  excerpt: string | null;
  author_id: number | null;
  author_name: string | null;
  target_removed: boolean;
}

/** Postgres' unique-violation code. */
const UNIQUE_VIOLATION = '23505';

/** Every query over `community_reports` (0131). ACTIVITY: always the org's own rows. */
@Injectable()
export class CommunityReportsRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * One OPEN report per person per post or reply: a repeat is a no-op
   * (false), enforced by the 0131 partial unique indexes, so two quick
   * clicks cannot write two rows.
   */
  async createOpen(
    scope: OrgScope,
    input: { postId: number; replyId: number | null; reporterId: number; reason: string; details: string | null },
  ): Promise<boolean> {
    try {
      const rows = await this.db.all<{ id: number }>(sql`
        INSERT INTO community_reports (organization_id, post_id, reply_id, reporter_id, reason, details)
        SELECT ${scope.organizationId}, ${input.postId}, ${input.replyId}, ${input.reporterId}, ${input.reason}, ${input.details}
         WHERE NOT EXISTS (
           SELECT 1 FROM community_reports cr
            WHERE cr.organization_id = ${scope.organizationId} AND cr.reporter_id = ${input.reporterId}
              AND cr.status = 'open' AND cr.post_id = ${input.postId}
              AND cr.reply_id IS NOT DISTINCT FROM ${input.replyId}::integer
         )
        RETURNING id
      `);
      return rows.length > 0;
    } catch (error) {
      if ((error as { code?: string })?.code === UNIQUE_VIOLATION) return false;
      throw error;
    }
  }

  async list(scope: OrgScope, status: 'open' | 'resolved'): Promise<ReportListRow[]> {
    return this.db.all<ReportListRow>(sql`
      SELECT cr.id, cr.post_id, p.public_id AS post_public_id, cr.reply_id,
             cr.reason, cr.details, cr.reporter_id,
             NULLIF(TRIM(COALESCE(ru.first_name, '') || ' ' || COALESCE(ru.last_name, '')), '') AS reporter_name,
             cr.created_at, cr.status, cr.action, cr.resolved_at,
             LEFT(COALESCE(CASE WHEN cr.reply_id IS NOT NULL THEN r.body
                                ELSE NULLIF(TRIM(COALESCE(p.title, '') || ' ' || COALESCE(p.body, '')), '') END, ''), 280) AS excerpt,
             CASE WHEN cr.reply_id IS NOT NULL THEN r.user_id ELSE p.user_id END AS author_id,
             NULLIF(TRIM(COALESCE(au.first_name, '') || ' ' || COALESCE(au.last_name, '')), '') AS author_name,
             (p.deleted_at IS NOT NULL OR (cr.reply_id IS NOT NULL AND r.deleted_at IS NOT NULL)) AS target_removed
        FROM community_reports cr
        JOIN community_posts p ON p.id = cr.post_id
        LEFT JOIN community_replies r ON r.id = cr.reply_id
        LEFT JOIN users ru ON ru.id = cr.reporter_id
        LEFT JOIN users au ON au.id = CASE WHEN cr.reply_id IS NOT NULL THEN r.user_id ELSE p.user_id END
       WHERE ${orgScope('cr', scope)} AND cr.status = ${status}
       ORDER BY cr.created_at DESC, cr.id DESC
       LIMIT 500
    `);
  }

  async find(scope: OrgScope, id: number) {
    const rows = await this.db.all<{ id: number; post_id: number; reply_id: number | null; status: string }>(sql`
      SELECT cr.id, cr.post_id, cr.reply_id, cr.status
        FROM community_reports cr
       WHERE cr.id = ${id} AND ${orgScope('cr', scope)}
    `);
    return rows[0] ?? null;
  }

  /**
   * Resolve every OPEN report on the same target (post, or one reply) at
   * once: a moderator decides about the content, not about each reporter.
   */
  async resolveTarget(
    scope: OrgScope,
    target: { postId: number; replyId: number | null },
    action: 'kept' | 'removed',
    byUserId: number,
  ): Promise<number> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE community_reports cr
         SET status = 'resolved', action = ${action}, resolved_by = ${byUserId}, resolved_at = now()
       WHERE ${orgScope('cr', scope)} AND cr.status = 'open' AND cr.post_id = ${target.postId}
         AND cr.reply_id IS NOT DISTINCT FROM ${target.replyId}::integer
      RETURNING cr.id
    `);
    return rows.length;
  }

  /** A post's author, alive or not, for the own-post check. */
  async postAuthor(scope: OrgScope, postId: number): Promise<number | null> {
    const rows = await this.db.all<{ user_id: number }>(sql`
      SELECT p.user_id FROM community_posts p WHERE p.id = ${postId} AND ${orgScope('p', scope)}
    `);
    return rows[0] ? Number(rows[0].user_id) : null;
  }

  async replyAuthor(scope: OrgScope, replyId: number): Promise<number | null> {
    const rows = await this.db.all<{ user_id: number }>(sql`
      SELECT r.user_id FROM community_replies r WHERE r.id = ${replyId} AND ${orgScope('r', scope)}
    `);
    return rows[0] ? Number(rows[0].user_id) : null;
  }
}
