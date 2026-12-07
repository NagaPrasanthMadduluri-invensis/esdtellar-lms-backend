import { Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { orgScope, type OrgScope } from '@/database/org-scope';
import { pointEventsSql } from '@/modules/leaderboard/point-events.sql';

export interface LeaderboardRow {
  id: number;
  first_name: string;
  last_name: string;
  department: string | null;
  /** Profile picture path (0047), or null. */
  avatar_url: string | null;
  /** The learner's own opt-out from every ranking colleagues see (0064). */
  leaderboard_hidden: number;
  /** DISTINCT assessments passed — not attempts. */
  passed: number;
  /** Badges actually earned (`user_badges`), the number the Achievements page shows. */
  badge_count: number;
  /** Every attempt, passing or not — the denominator for efficiency. */
  attempts: number;
  avg_score: number | null;
  courses_month: number;
  /** SUM over `pointEvents` — the only place points are computed. */
  points: number;
  month_points: number;
  /** When they last earned points — the earlier finisher wins a points tie. */
  last_earned_at: string | null;
  /**
   * Course completion — the SAME definition the admin analytics column shows
   * (all lesson completions over the lessons in assigned courses), so ranking
   * by it matches the % already on screen. The rank is: top 3 by points, then
   * the rest by this (§10.5).
   */
  completed_lessons: number;
  assigned_lessons: number;
}

export interface PointEventRow {
  user_id: number;
  /** A `POINT_RULES` key. */
  rule: string;
  points: number;
  earned_at: string;
  detail: string;
}

/** The scoring state in force for an organization, read in one round trip. */
export interface ScoringStateRow {
  /** Null when the organization has never saved (the defaults are in force). */
  version: number | null;
  rule_values: Record<string, number> | null;
  rule_enabled: Record<string, boolean> | null;
  gamification_enabled: boolean | null;
  effective_from: string | null;
  saved_by: number | null;
  saved_by_first: string | null;
  saved_by_last: string | null;
  locked: boolean;
  locked_by: number | null;
  locked_by_first: string | null;
  locked_by_last: string | null;
  locked_at: string | null;
}

@Injectable()
export class LeaderboardRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /** Every points event, priced. The one definition lives in `point-events.sql.ts`. */
  private pointEvents(scope: OrgScope, userId?: number): SQL {
    return pointEventsSql(scope, userId);
  }

  /**
   * One row per active learner, with everything the standings and the
   * recognition cards need.
   *
   * Two things here are deliberate and were previously wrong:
   *
   *  - passes are `COUNT(DISTINCT assessment_id)`. Counting rows meant a
   *    learner who re-took an assessment they had ALREADY passed got credit
   *    again. (Points now come from `pointEvents`, which pays one tier per
   *    assessment for the same reason.)
   *  - `is_active = 1`. Deactivated learners used to keep competing, and the
   *    admin dashboard's own user count already excluded them, so the same
   *    admin saw two different totals.
   *
   * `points` / `month_points` are `pointEvents` summed in SQL (§7.2), in the
   * same round trip.
   */
  /**
   * The organization's leaderboard switch and name display (0064). Read
   * beside the standings, one row by primary key. A missing row (which a
   * verified scope never produces) falls back to on + initials.
   */
  async settings(
    scope: OrgScope,
  ): Promise<{ leaderboard_enabled: number; leaderboard_name_display: string }> {
    const rows = await this.db.all<{
      leaderboard_enabled: number;
      leaderboard_name_display: string;
    }>(sql`
      SELECT leaderboard_enabled, leaderboard_name_display
        FROM organizations
       WHERE id = ${scope.organizationId}
    `);
    return rows[0] ?? { leaderboard_enabled: 1, leaderboard_name_display: 'initial' };
  }

  async standings(
    scope: OrgScope,
    thisMonth: string,
  ): Promise<LeaderboardRow[]> {
    return this.db.all<LeaderboardRow>(sql`
      SELECT u.id, u.first_name, u.last_name, u.department, u.avatar_url,
        u.leaderboard_hidden,
        (SELECT COUNT(DISTINCT t.assessment_id) FROM user_assessment_attempts t
         WHERE t.user_id = u.id AND t.is_passed = 1) AS passed,
        (SELECT COUNT(*) FROM user_badges ub
         WHERE ub.user_id = u.id
           AND ub.organization_id = ${scope.organizationId}) AS badge_count,
        (SELECT COUNT(*) FROM user_assessment_attempts t
         WHERE t.user_id = u.id) AS attempts,
        (SELECT AVG(t.percentage) FROM user_assessment_attempts t
         WHERE t.user_id = u.id) AS avg_score,
        (SELECT COUNT(DISTINCT cm.course_id)
         FROM user_lesson_completions c
         JOIN lessons l ON l.id = c.lesson_id
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE c.user_id = u.id
           AND to_char(c.completed_at, 'YYYY-MM') = ${thisMonth}) AS courses_month,
        (SELECT COUNT(*) FROM user_lesson_completions c
         WHERE c.user_id = u.id) AS completed_lessons,
        (SELECT COUNT(DISTINCT l.id)
         FROM user_course_assignments uca
         JOIN course_modules cm ON cm.course_id = uca.course_id
         JOIN lessons l ON l.module_id = cm.id
         WHERE uca.user_id = u.id) AS assigned_lessons,
        COALESCE(p.points, 0) AS points,
        COALESCE(p.month_points, 0) AS month_points,
        p.last_earned_at AS last_earned_at
      FROM users u
      LEFT JOIN (
        SELECT ev.user_id,
               SUM(ev.points) AS points,
               SUM(CASE WHEN to_char(ev.earned_at, 'YYYY-MM') = ${thisMonth}
                        THEN ev.points ELSE 0 END) AS month_points,
               -- When they last earned points: the podium breaks a points tie
               -- in favour of whoever got there FIRST (earlier wins).
               MAX(CASE WHEN ev.points <> 0 THEN ev.earned_at END) AS last_earned_at
        FROM ${this.pointEvents(scope)} ev
        GROUP BY ev.user_id
      ) p ON p.user_id = u.id
      WHERE u.role = 'learner' AND u.is_active = 1 AND ${orgScope('u', scope)}
    `);
  }

  /** One learner's point events, newest first — the Achievements history. */
  async history(scope: OrgScope, userId: number, limit: number): Promise<PointEventRow[]> {
    return this.db.all<PointEventRow>(sql`
      SELECT ev.user_id, ev.rule, ev.points, ev.earned_at, ev.detail
      FROM ${this.pointEvents(scope, userId)} ev
      WHERE ev.points <> 0
      ORDER BY ev.earned_at DESC NULLS LAST
      LIMIT ${limit}
    `);
  }

  /**
   * The latest rule version and the lock, in one round trip. Both are primary
   * or leftmost-index lookups on the organization, so this is cheap enough to
   * run beside every standings read.
   */
  async scoringState(scope: OrgScope): Promise<ScoringStateRow> {
    const rows = await this.db.all<ScoringStateRow>(sql`
      SELECT s.version, s.rule_values, s.rule_enabled, s.gamification_enabled,
             s.effective_from, s.saved_by,
             su.first_name AS saved_by_first, su.last_name AS saved_by_last,
             (l.organization_id IS NOT NULL) AS locked,
             l.locked_by, lu.first_name AS locked_by_first,
             lu.last_name AS locked_by_last, l.locked_at
      FROM (SELECT ${scope.organizationId}::int AS organization_id) o
      LEFT JOIN LATERAL (
        SELECT version, rule_values, rule_enabled, gamification_enabled,
               effective_from, saved_by
        FROM scoring_rule_sets
        WHERE organization_id = o.organization_id
        ORDER BY version DESC
        LIMIT 1
      ) s ON true
      LEFT JOIN users su ON su.id = s.saved_by
      LEFT JOIN scoring_locks l ON l.organization_id = o.organization_id
      LEFT JOIN users lu ON lu.id = l.locked_by
    `);
    return rows[0];
  }

  /**
   * What this learner's own events actually paid for courses and sessions,
   * grouped, for the course cards' "earned" figure. One query per request,
   * priced when each event happened (forward-only).
   */
  async earnedByCourse(
    scope: OrgScope,
    userId: number,
  ): Promise<Array<{ course_id: number | null; session_id: number | null; points: number }>> {
    return this.db.all(sql`
      SELECT ev.course_id, ev.session_id, SUM(ev.points)::int AS points
      FROM ${this.pointEvents(scope, userId)} ev
      WHERE ev.rule IN ('course_completed', 'finished_early', 'assessment_passed',
                        'top_score', 'perfect_score', 'session_attended')
      GROUP BY ev.course_id, ev.session_id
    `);
  }

  /** One learner's all-time total (a SUM over the same events the board sums). */
  async userTotal(scope: OrgScope, userId: number): Promise<number> {
    const rows = await this.db.all<{ total: number }>(sql`
      SELECT COALESCE(SUM(ev.points), 0)::int AS total
      FROM ${this.pointEvents(scope, userId)} ev
    `);
    return Number(rows[0]?.total ?? 0);
  }
}
