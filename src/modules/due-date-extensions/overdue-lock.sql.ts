import { sql } from 'drizzle-orm';

import { indiaTodaySql } from '@/database/india-time';
import { courseCompleteSql } from '@/modules/journeys/course-complete.sql';

// Table aliases are always literals at the call site, never request input,
// but the same plain-identifier check `orgScope` uses keeps that enforced.
const SAFE_ALIAS = /^[a-z_][a-z0-9_]*$/;

function alias(name: string) {
  if (!SAFE_ALIAS.test(name)) {
    throw new Error(`overdue-lock: "${name}" is not a safe SQL identifier`);
  }
  return sql.identifier(name);
}

/**
 * The ONE definition of "locked by its due date", as a boolean expression, so
 * the write guard and every learner payload agree (BACKEND_STRUCTURE.md §10).
 *
 * Locked when ALL hold:
 *  - the assignment carries a STORED due date (an Admin chose it). The shown
 *    "assigned + 44 days" fallback never locks: locking on a date nobody
 *    picked would surprise learners;
 *  - that date is before today's India day (`indiaTodaySql()`, the same day
 *    boundary the `course_overdue` sweep uses);
 *  - the course is not complete (every active lesson done, every active
 *    assessment passed);
 *  - it is not a session, external-certification or xAPI-completion companion
 *    course: the learner cannot act on those (same exclusions as reminders).
 *
 * `ucaAlias` is a `user_course_assignments` alias and `courseAlias` a
 * `courses` alias, both already in the caller's FROM clause.
 */
export function overdueLockedSql(ucaAlias: string, courseAlias: string) {
  const a = alias(ucaAlias);
  const c = alias(courseAlias);
  return sql`(
    ${a}.due_date IS NOT NULL
    AND ${a}.due_date <> ''
    AND ${a}.due_date::date < ${indiaTodaySql()}
    AND ${c}.session_id IS NULL
    AND ${c}.external_certification_id IS NULL
    AND ${c}.xapi_completion_id IS NULL
    AND NOT ${courseCompleteSql(sql`${c}.id`, sql`${a}.user_id`)}
  )`;
}

/**
 * Three scalar columns describing an assignment's requests, for a list query
 * that cannot afford a round trip per row: `ext_used`, `ext_pending`,
 * `ext_latest_status`. Each is an index lookup on `idx_due_ext_assignment`.
 */
export function extensionSummarySql(ucaAlias: string) {
  const a = alias(ucaAlias);
  return sql`
    (SELECT COUNT(*)::int FROM due_date_extension_requests x
      WHERE x.assignment_id = ${a}.id) AS ext_used,
    EXISTS (SELECT 1 FROM due_date_extension_requests x
      WHERE x.assignment_id = ${a}.id AND x.status = 'pending') AS ext_pending,
    (SELECT x.status FROM due_date_extension_requests x
      WHERE x.assignment_id = ${a}.id
      ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS ext_latest_status,
    (SELECT MAX(x.created_at) FROM due_date_extension_requests x
      WHERE x.assignment_id = ${a}.id AND x.status = 'pending') AS ext_pending_at`;
}
