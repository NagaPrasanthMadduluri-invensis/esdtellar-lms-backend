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
 * NOT a learning day (lead decision, 2026-12-14, following history import
 * D1 "history is not new activity"): the lesson completion of an IMPORTED
 * External completion's companion course (`source = 'import'`). It counts in
 * learning hours, Analytics and reports on its original day, but an import
 * that reaches last week must never lift a streak, a streak milestone or the
 * weekly goal. An xAPI completion's companion still counts, as before.
 *
 * `userId` narrows to one learner (Home, milestones); without it, the whole
 * organization (leaderboard).
 */
/**
 * True unless the lesson belongs to the companion course of an IMPORTED
 * External completion (history import, 0132). One definition, used by every
 * learning-day and weekly-goal query.
 */
export function notImportedLessonSql(lessonId: SQL): SQL {
  return sql`NOT EXISTS (
      SELECT 1 FROM lessons nil
        JOIN course_modules nicm ON nicm.id = nil.module_id
        JOIN courses nico ON nico.id = nicm.course_id
        JOIN external_completions nix ON nix.id = nico.xapi_completion_id AND nix.source = 'import'
       WHERE nil.id = ${lessonId})`;
}

/** The same test on a course row (`co`, may be NULL from a LEFT JOIN). */
export function importedCourseSql(courseAlias: string): SQL {
  return sql`EXISTS (
      SELECT 1 FROM external_completions nix
       WHERE nix.id = ${sql.identifier(courseAlias)}.xapi_completion_id AND nix.source = 'import')`;
}

export function learningDaysSql(scope: OrgScope, sinceDays: number, userId?: number): SQL {
  const one = (alias: string) => (userId === undefined ? sql`` : sql`AND ${sql.identifier(alias)}.user_id = ${userId}`);
  const since = (col: SQL) => sql`${col} >= now() - (${sinceDays} || ' days')::interval`;
  return sql`
    SELECT c.user_id, ${indiaDaySql(sql`c.completed_at`)} AS day
    FROM user_lesson_completions c
    WHERE ${orgScope('c', scope)} ${one('c')} AND ${since(sql`c.completed_at`)}
      AND ${notImportedLessonSql(sql`c.lesson_id`)}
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
