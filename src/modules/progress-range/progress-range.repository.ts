import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { indiaDayEndSql, indiaDaySql, indiaDaysWindowSql } from '@/database/india-time';
import { idList } from '@/database/id-list';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';

/**
 * The per-range facts for one learner that no other module already reads
 * (0100). Raw SQL, snake_case rows, explicit columns, one query per section
 * and no query in a loop (§7.1).
 *
 * Every timestamp is read on its India day through `database/india-time.ts`
 * (`indiaDaysWindowSql`, `indiaDaySql`): the connection runs on the
 * database's default zone, so a bare `::date` would be the UTC day.
 * `from` and `to` are inclusive `YYYY-MM-DD` days.
 *
 * Learning minutes are NOT here: they come from LearningHoursService, the
 * one definition of an hour (§10.4).
 */

/** One assignment's facts for the range. */
export interface CourseRangeFactsRow {
  enrollment_id: number;
  course_id: number;
  assigned_day: string;
  total_lessons: number;
  /** Active lessons completed on or before `to`. */
  lessons_done_by_to: number;
  has_scorm: boolean;
  /** A lesson completion, an assessment attempt or a SCORM attempt in the range. */
  worked: boolean;
  /** Best assessment percentage among attempts submitted in the range. */
  best_in_range: number | null;
  /** Whether an attempt submitted in the range passed. */
  passed_in_range: boolean;
  failed_in_range: boolean;
  /** A passing attempt submitted on or before `to`. */
  passed_by_to: boolean;
  /** Best SCORM attempt percentage in the range, for the course's packages. */
  scorm_best_in_range: number | null;
  /** Approved extensions, oldest first: the date asked about and the decision day. */
  due_history: Array<{ due: string | null; decided: string | null }> | null;
  path_title: string | null;
}

export interface SkillGainedRow {
  name: string;
  course_id: number | null;
  course_title: string | null;
  earned_at: string;
}

export interface CourseSkillRow {
  course_id: number;
  name: string;
}

export interface JourneyStepRow {
  journey_id: number;
  title: string;
  assigned_at: string;
  completed_at: string | null;
  course_id: number;
  course_name: string;
  sort_order: number;
}

export interface SessionInRangeRow {
  id: number;
  title: string;
  date: string;
  end_date: string | null;
  session_type: string | null;
  trainer: string | null;
  attendance_status: string | null;
  /** The session's companion training course, whose minutes are its minutes. */
  course_id: number | null;
}

export interface EngagementDayRow {
  day: string;
  active_seconds: number;
}

export interface LearnerProfileRow {
  id: number;
  first_name: string | null;
  last_name: string | null;
  department: string | null;
}

export interface LearnerAndOrgRow {
  id: number;
  name: string;
  department: string | null;
  organization: string | null;
}

@Injectable()
export class ProgressRangeRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * One row per course assignment the learner holds — the same rows
   * `GET /learner/courses` lists (sessions' companion courses and xAPI
   * completions left out) — with the facts the range needs as correlated
   * scalars, so it stays one round trip however many courses there are
   * (§7.5).
   */
  async courseRangeFacts(
    scope: OrgScope,
    userId: number,
    from: string,
    to: string,
  ): Promise<CourseRangeFactsRow[]> {
    return this.db.all<CourseRangeFactsRow>(sql`
      SELECT uca.id AS enrollment_id,
             c.id AS course_id,
             ${indiaDaySql(sql`uca.assigned_at`)}::text AS assigned_day,
             (SELECT COUNT(*)::int FROM lessons l
                JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1) AS total_lessons,
             (SELECT COUNT(*)::int FROM user_lesson_completions ulc
                JOIN lessons l ON l.id = ulc.lesson_id
                JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1
                 AND ulc.user_id = ${userId}
                 AND ulc.completed_at < ${indiaDayEndSql(to)}) AS lessons_done_by_to,
             EXISTS (SELECT 1 FROM lessons l
                JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1
                 AND l.content_type = 'scorm') AS has_scorm,
             (EXISTS (SELECT 1 FROM user_lesson_completions ulc
                JOIN lessons l ON l.id = ulc.lesson_id
                JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = c.id AND ulc.user_id = ${userId}
                 AND ${indiaDaysWindowSql(sql`ulc.completed_at`, from, to)})
              OR EXISTS (SELECT 1 FROM user_assessment_attempts t
                JOIN assessments a ON a.id = t.assessment_id
               WHERE a.course_id = c.id AND t.user_id = ${userId}
                 AND ${indiaDaysWindowSql(sql`t.submitted_at`, from, to)})
              OR EXISTS (SELECT 1 FROM scorm_attempts sa
                JOIN lessons l ON l.scorm_package_id = sa.package_id
                JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = c.id AND sa.user_id = ${userId}
                 AND ${orgScope('sa', scope)}
                 AND ${indiaDaysWindowSql(sql`sa.submitted_at`, from, to)})) AS worked,
             (SELECT MAX(t.percentage) FROM user_assessment_attempts t
                JOIN assessments a ON a.id = t.assessment_id
               WHERE a.course_id = c.id AND t.user_id = ${userId}
                 AND ${indiaDaysWindowSql(sql`t.submitted_at`, from, to)}) AS best_in_range,
             EXISTS (SELECT 1 FROM user_assessment_attempts t
                JOIN assessments a ON a.id = t.assessment_id
               WHERE a.course_id = c.id AND t.user_id = ${userId} AND t.is_passed = 1
                 AND ${indiaDaysWindowSql(sql`t.submitted_at`, from, to)}) AS passed_in_range,
             EXISTS (SELECT 1 FROM user_assessment_attempts t
                JOIN assessments a ON a.id = t.assessment_id
               WHERE a.course_id = c.id AND t.user_id = ${userId} AND t.is_passed = 0
                 AND ${indiaDaysWindowSql(sql`t.submitted_at`, from, to)}) AS failed_in_range,
             EXISTS (SELECT 1 FROM user_assessment_attempts t
                JOIN assessments a ON a.id = t.assessment_id
               WHERE a.course_id = c.id AND t.user_id = ${userId} AND t.is_passed = 1
                 AND t.submitted_at < ${indiaDayEndSql(to)}) AS passed_by_to,
             (SELECT MAX(sa.percentage) FROM scorm_attempts sa
               WHERE sa.user_id = ${userId} AND ${orgScope('sa', scope)}
                 AND ${indiaDaysWindowSql(sql`sa.submitted_at`, from, to)}
                 AND sa.package_id IN (
                   SELECT l.scorm_package_id FROM lessons l
                     JOIN course_modules cm ON cm.id = l.module_id
                    WHERE cm.course_id = c.id AND l.scorm_package_id IS NOT NULL)) AS scorm_best_in_range,
             (SELECT json_agg(json_build_object(
                       'due', r.due_date_at_request,
                       'decided', ${indiaDaySql(sql`r.decided_at`)}::text)
                     ORDER BY r.decided_at)
                FROM due_date_extension_requests r
               WHERE r.assignment_id = uca.id AND r.status = 'approved'
                 AND ${orgScope('r', scope)}) AS due_history,
             j.title AS path_title
        FROM user_course_assignments uca
        JOIN courses c ON c.id = uca.course_id AND c.is_active = 1
         AND c.xapi_completion_id IS NULL AND c.session_id IS NULL
   LEFT JOIN journeys j ON j.id = uca.source_journey_id AND ${orgScope('j', scope)}
       WHERE uca.user_id = ${userId} AND ${orgScope('uca', scope)}
    `);
  }

  /** Certificates issued to the learner in the range, revoked ones left out. */
  async certificatesIssued(
    scope: OrgScope,
    userId: number,
    from: string,
    to: string,
  ): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n
        FROM certificates ct
       WHERE ct.user_id = ${userId} AND ${orgScope('ct', scope)}
         AND ct.is_revoked = 0
         AND ${indiaDaysWindowSql(sql`ct.issued_at`, from, to)}
    `);
    return Number(rows[0]?.n ?? 0);
  }

  /** Skills the learner earned in the range, with the course that gave them. */
  async skillsGained(
    scope: OrgScope,
    userId: number,
    from: string,
    to: string,
  ): Promise<SkillGainedRow[]> {
    return this.db.all<SkillGainedRow>(sql`
      SELECT sk.name, c.id AS course_id, c.name AS course_title, us.earned_at
        FROM user_skills us
        JOIN skills sk ON sk.id = us.skill_id
   LEFT JOIN courses c ON c.id = us.source_course_id
       WHERE us.user_id = ${userId} AND ${orgScope('us', scope)}
         AND ${indiaDaysWindowSql(sql`us.earned_at`, from, to)}
       ORDER BY us.earned_at, sk.name
    `);
  }

  /** The skills each of these courses teaches. */
  async skillsOfCourses(
    scope: OrgScope,
    courseIds: number[],
  ): Promise<CourseSkillRow[]> {
    if (courseIds.length === 0) return [];
    return this.db.all<CourseSkillRow>(sql`
      SELECT cs.course_id, sk.name
        FROM course_skills cs
        JOIN skills sk ON sk.id = cs.skill_id AND sk.is_active = 1
       WHERE cs.course_id IN ${idList(courseIds)} AND ${contentScope('sk', scope)}
       ORDER BY cs.course_id, sk.name
    `);
  }

  /** Every required step of every learning path the learner is enrolled in, in order. */
  async journeySteps(scope: OrgScope, userId: number): Promise<JourneyStepRow[]> {
    return this.db.all<JourneyStepRow>(sql`
      SELECT je.journey_id, j.title, je.assigned_at, je.completed_at,
             jc.course_id, c.name AS course_name, jc.sort_order
        FROM journey_enrollments je
        JOIN journeys j ON j.id = je.journey_id
        JOIN journey_courses jc ON jc.journey_id = je.journey_id AND jc.is_required = 1
        JOIN courses c ON c.id = jc.course_id
       WHERE je.user_id = ${userId} AND ${orgScope('je', scope)}
       ORDER BY je.journey_id, jc.sort_order, jc.id
    `);
  }

  /**
   * Sessions the learner is rostered on that run on a day in the range
   * (cancelled ones left out), with their attendance and companion course.
   */
  async sessionsInRange(
    scope: OrgScope,
    userId: number,
    from: string,
    to: string,
  ): Promise<SessionInRangeRow[]> {
    return this.db.all<SessionInRangeRow>(sql`
      SELECT s.id, s.title, s.date, s.end_date, s.session_type, s.trainer,
             sa.status AS attendance_status,
             (SELECT tc.id FROM courses tc WHERE tc.session_id = s.id
               ORDER BY tc.id LIMIT 1) AS course_id
        FROM session_roster sr
        JOIN sessions s ON s.id = sr.session_id
   LEFT JOIN session_attendance sa
          ON sa.session_id = sr.session_id AND sa.user_id = sr.user_id
       WHERE sr.user_id = ${userId} AND ${orgScope('s', scope)}
         AND s.status <> 'cancelled'
         AND s.date <= ${to}
         AND COALESCE(s.end_date, s.date) >= ${from}
       ORDER BY s.date, s.start_time
    `);
  }

  /** Seconds the learner was active on each day of the range. */
  async engagementDays(
    scope: OrgScope,
    userId: number,
    from: string,
    to: string,
  ): Promise<EngagementDayRow[]> {
    return this.db.all<EngagementDayRow>(sql`
      SELECT e.day::text AS day, e.active_seconds
        FROM engagement_daily e
       WHERE e.user_id = ${userId} AND ${orgScope('e', scope)}
         AND e.day BETWEEN ${from}::date AND ${to}::date
    `);
  }

  /** Every learner in the organization, for the department and org comparisons. */
  async learnerProfiles(scope: OrgScope): Promise<LearnerProfileRow[]> {
    return this.db.all<LearnerProfileRow>(sql`
      SELECT u.id, u.first_name, u.last_name, u.department
        FROM users u
       WHERE u.role = 'learner' AND ${orgScope('u', scope)}
    `);
  }

  /** The learner's name and department, and their organization's name. */
  async learnerAndOrg(scope: OrgScope, userId: number): Promise<LearnerAndOrgRow | null> {
    const rows = await this.db.all<LearnerAndOrgRow>(sql`
      SELECT u.id,
             TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS name,
             u.department,
             o.name AS organization
        FROM users u
        JOIN organizations o ON o.id = u.organization_id
       WHERE u.id = ${userId} AND ${orgScope('u', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }
}
