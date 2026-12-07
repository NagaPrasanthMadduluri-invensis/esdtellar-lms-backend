import { sql } from 'drizzle-orm';

/**
 * The ONE definition of a complete course, matching
 * `CertificatesService.evaluate()`: every active lesson done, and any active
 * assessment passed. Written as an expression so a caller stays one query.
 *
 * Shared by the journey gate (is an earlier step finished?) and the due-date
 * lock (is an overdue course already finished?). Extracted verbatim from
 * `JourneyGateService`, with no change in behaviour.
 */
export function courseCompleteSql(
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
