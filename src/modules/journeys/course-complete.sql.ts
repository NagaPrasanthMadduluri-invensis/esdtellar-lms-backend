import { sql, type SQL } from 'drizzle-orm';

/**
 * THE ONE DEFINITION OF A COMPLETED COURSE (owner 2026-12-11: "with the
 * certificate off, that should not block the course completion").
 *
 * A learner has completed a course when
 *
 *   1. a completion is RECORDED for them (`course_completions`, 0108) — written
 *      once by every completion seam (`CertificatesService.autoIssue`), by a
 *      manual certificate issue, before a completion rule changes
 *      (`CoursesService.update`) and, for history, by the 0115 backfill
 *      (every certificate ever issued and everyone who met the definition) —
 *      whatever the course looks like now: a completion is never revoked by
 *      adding a lesson or changing the rule; OR
 *   2. the course has no custom completion rule and they meet the DEFAULT rule
 *      right now (every active lesson done, every active assessment passed).
 *      This covers the moment between meeting it and the next completion seam
 *      (for example an assessment deactivated after their last lesson).
 *
 * Completion NEVER depends on a certificate: a course whose certificate is
 * switched off (0105), a session's training and an external certification
 * complete exactly like any other course. Certificates stay the source only
 * for certificate things (lists, codes, downloads, verification, "certificates
 * earned").
 *
 * Every reader that decides "completed" — journeys, the overdue lock, the
 * leaderboard, learner pages, admin reports and analytics, the users progress
 * list, badges, AI insights, progress-range, my-data, search — goes through
 * the fragments in this file, so they cannot disagree. Written as expressions
 * so a caller stays one query.
 */
export function courseCompleteSql(courseIdExpr: SQL, userIdExpr: SQL): SQL {
  return sql`(
      EXISTS (
        SELECT 1 FROM course_completions ccx
        WHERE ccx.course_id = ${courseIdExpr} AND ccx.user_id = ${userIdExpr}
      )
      OR (
        (SELECT ccr.completion_rule IS NULL FROM courses ccr WHERE ccr.id = ${courseIdExpr})
        AND ${defaultCourseCompleteSql(courseIdExpr, userIdExpr)}
      )
    )`;
}

/**
 * WHEN the course was completed, by the same definition — NULL when it is not.
 * The recorded moment; for a not-yet-recorded default-rule completion, the
 * later of the last lesson and the first pass (the moment it was met, the same
 * date the backfill and a rule change record).
 */
export function courseCompletedAtSql(courseIdExpr: SQL, userIdExpr: SQL): SQL {
  return sql`COALESCE(
      (SELECT MIN(ccx.completed_at) FROM course_completions ccx
        WHERE ccx.course_id = ${courseIdExpr} AND ccx.user_id = ${userIdExpr}),
      CASE WHEN (SELECT ccr.completion_rule IS NULL FROM courses ccr WHERE ccr.id = ${courseIdExpr})
                AND ${defaultCourseCompleteSql(courseIdExpr, userIdExpr)}
           THEN ${derivedCompletedAtSql(courseIdExpr, userIdExpr)} END
    )`;
}

/**
 * The moment a learner met a course's definition: the later of their last
 * lesson completion and their first passing attempt (never NULL for someone
 * who has completed a lesson). Shared with the rule-change snapshot and the
 * 0115 backfill.
 */
export function derivedCompletedAtSql(courseIdExpr: SQL, userIdExpr: SQL): SQL {
  return sql`GREATEST(
      (SELECT MAX(ulcx.completed_at) FROM user_lesson_completions ulcx
         JOIN lessons lx ON lx.id = ulcx.lesson_id
        WHERE lx.course_id = ${courseIdExpr} AND ulcx.user_id = ${userIdExpr}),
      (SELECT MIN(tx.submitted_at) FROM user_assessment_attempts tx
         JOIN assessments ax ON ax.id = tx.assessment_id
        WHERE ax.course_id = ${courseIdExpr} AND tx.user_id = ${userIdExpr}
          AND tx.is_passed = 1)
    )`;
}

/**
 * Every completion in one organization as rows of
 * (user_id, course_id, completed_at) — for readers that count or date
 * completions in bulk (reports, insights, progress-range). One row per
 * learner and course: the recorded ones, plus default-rule completions on an
 * assignment not recorded yet. Activity is the learner's org (§10.12).
 */
export function courseCompletionsSql(organizationId: number, userId?: number): SQL {
  const forUser = (alias: string) =>
    userId === undefined ? sql`` : sql`AND ${sql.identifier(alias)}.user_id = ${userId}`;
  return sql`(
      SELECT cc.user_id, cc.course_id, cc.completed_at
        FROM course_completions cc
       WHERE cc.organization_id = ${organizationId} ${forUser('cc')}
      UNION ALL
      SELECT uca.user_id, uca.course_id,
             ${derivedCompletedAtSql(sql`uca.course_id`, sql`uca.user_id`)} AS completed_at
        FROM user_course_assignments uca
        JOIN courses ccr ON ccr.id = uca.course_id AND ccr.completion_rule IS NULL
       WHERE uca.organization_id = ${organizationId} ${forUser('uca')}
         AND NOT EXISTS (
           SELECT 1 FROM course_completions ccx
            WHERE ccx.course_id = uca.course_id AND ccx.user_id = uca.user_id
         )
         AND ${defaultCourseCompleteSql(sql`uca.course_id`, sql`uca.user_id`)}
    )`;
}

/**
 * The DEFAULT rule alone — every active lesson done and every active
 * assessment passed — for a course with no `completion_rule`. Not a
 * definition of completion on its own: use `courseCompleteSql`.
 */
export function defaultCourseCompleteSql(courseIdExpr: SQL, userIdExpr: SQL): SQL {
  return sql`(
      EXISTS (
        SELECT 1 FROM lessons dl
        JOIN course_modules dcm ON dcm.id = dl.module_id
        WHERE dcm.course_id = ${courseIdExpr} AND dl.is_active = 1 AND dcm.is_active = 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM lessons dl
        JOIN course_modules dcm ON dcm.id = dl.module_id
        WHERE dcm.course_id = ${courseIdExpr} AND dl.is_active = 1 AND dcm.is_active = 1
          AND NOT EXISTS (
            SELECT 1 FROM user_lesson_completions dulc
            WHERE dulc.lesson_id = dl.id AND dulc.user_id = ${userIdExpr}
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM assessments da
        WHERE da.course_id = ${courseIdExpr} AND da.is_active = 1
          AND NOT EXISTS (
            SELECT 1 FROM user_assessment_attempts dt
            WHERE dt.assessment_id = da.id AND dt.user_id = ${userIdExpr}
              AND dt.is_passed = 1
          )
      )
    )`;
}
