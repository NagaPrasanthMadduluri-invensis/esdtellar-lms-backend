import { sql, type SQL } from 'drizzle-orm';

import { indiaDaySql } from '@/database/india-time';
import { orgScope, type OrgScope } from '@/database/org-scope';

/**
 * THE definition of a learning day, for every streak (Home, My progress, the
 * streak milestones and the admin leaderboard). One row per (user_id, day),
 * India days, inside the last `sinceDays` days.
 *
 * Owner, 2026-12-13: time that counts toward learning hours counts toward the
 * streak too. So a day counts with any of:
 *   - a lesson completed
 *   - an assessment submitted
 *   - video watched (a progress row with seconds, touched that day)
 *   - SCORM time reported (a tracking row with total_time, touched that day)
 *   - learning done elsewhere logged for that day (0130, self-reported)
 *
 * `userId` narrows to one learner (Home, milestones); without it, the whole
 * organization (leaderboard).
 */
export function learningDaysSql(scope: OrgScope, sinceDays: number, userId?: number): SQL {
  const one = (alias: string) => (userId === undefined ? sql`` : sql`AND ${sql.identifier(alias)}.user_id = ${userId}`);
  const since = (col: SQL) => sql`${col} >= now() - (${sinceDays} || ' days')::interval`;
  return sql`
    SELECT c.user_id, ${indiaDaySql(sql`c.completed_at`)} AS day
    FROM user_lesson_completions c
    WHERE ${orgScope('c', scope)} ${one('c')} AND ${since(sql`c.completed_at`)}
    UNION
    SELECT a.user_id, ${indiaDaySql(sql`a.submitted_at`)} AS day
    FROM user_assessment_attempts a
    WHERE ${orgScope('a', scope)} ${one('a')} AND ${since(sql`a.submitted_at`)}
    UNION
    SELECT vp.user_id, ${indiaDaySql(sql`vp.updated_at`)} AS day
    FROM lesson_video_progress vp
    WHERE ${orgScope('vp', scope)} ${one('vp')} AND vp.watched_seconds > 0 AND ${since(sql`vp.updated_at`)}
    UNION
    SELECT st.user_id, ${indiaDaySql(sql`st.updated_at`)} AS day
    FROM scorm_tracking st
    WHERE ${orgScope('st', scope)} ${one('st')} AND st.total_time IS NOT NULL AND ${since(sql`st.updated_at`)}
    UNION
    SELECT e.user_id, e.completed_on AS day
    FROM external_learning e
    WHERE ${orgScope('e', scope)} ${one('e')}
      AND e.completed_on >= (${indiaDaySql(sql`now()`)} - ${sinceDays}::int)
  `;
}
