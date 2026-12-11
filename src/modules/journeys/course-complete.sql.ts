import { sql } from 'drizzle-orm';

/**
 * The ONE definition of a complete course, matching
 * `CertificatesService.evaluate()`: every active lesson done, and any active
 * assessment passed — or, for a course with a custom completion rule (0108),
 * a recorded completion under it. Written as an expression so a caller stays one query.
 *
 * Shared by the journey gate (is an earlier step finished?) and the due-date
 * lock (is an overdue course already finished?). Extracted verbatim from
 * `JourneyGateService`, with no change in behaviour.
 */
export function courseCompleteSql(
  courseIdExpr: ReturnType<typeof sql>,
  userIdExpr: ReturnType<typeof sql>,
) {
  /*
   * Custom completion rules (0108). A course with no rule keeps the default
   * definition below, derived exactly as before. A completion under a rule is
   * RECORDED when it happens (`course_completions.by_rule`, written by
   * CertificatesService.autoIssue) and honoured here whatever the rule says
   * now, so a rule change never revokes one (see the migration).
   */
  return sql`(
      (
        (SELECT cr.completion_rule IS NULL FROM courses cr WHERE cr.id = ${courseIdExpr})
        AND ${defaultCourseCompleteSql(courseIdExpr, userIdExpr)}
      )
      OR EXISTS (
        SELECT 1 FROM course_completions ccx
        WHERE ccx.course_id = ${courseIdExpr} AND ccx.user_id = ${userIdExpr}
          AND ccx.by_rule
      )
    )`;
}

/**
 * The DEFAULT rule alone — every active lesson done and every active
 * assessment passed — for a course with no `completion_rule`.
 */
export function defaultCourseCompleteSql(
  courseIdExpr: ReturnType<typeof sql>,
  userIdExpr: ReturnType<typeof sql>,
) {
  return sql`(
      EXISTS (
        SELECT 1 FROM lessons l
        JOIN course_modules cm ON cm.id = l.module_id
        WHERE cm.course_id = ${courseIdExpr} AND l.is_active = 1 AND cm.is_active = 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM lessons l
        JOIN course_modules cm ON cm.id = l.module_id
        WHERE cm.course_id = ${courseIdExpr} AND l.is_active = 1 AND cm.is_active = 1
          AND NOT EXISTS (
            SELECT 1 FROM user_lesson_completions ulc
            WHERE ulc.lesson_id = l.id AND ulc.user_id = ${userIdExpr}
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM assessments a
        WHERE a.course_id = ${courseIdExpr} AND a.is_active = 1
          AND NOT EXISTS (
            SELECT 1 FROM user_assessment_attempts t
            WHERE t.assessment_id = a.id AND t.user_id = ${userIdExpr}
              AND t.is_passed = 1
          )
      )
    )`;
}
