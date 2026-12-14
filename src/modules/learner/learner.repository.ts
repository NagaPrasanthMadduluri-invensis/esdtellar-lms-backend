import { extensionSummarySql, overdueLockedSql } from '@/modules/due-date-extensions/overdue-lock.sql';
import { courseCompleteSql, courseCompletedAtSql } from '@/modules/journeys/course-complete.sql';
import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { learningDaysSql } from '@/modules/learning-hours/learning-days.sql';
import { indiaDaySql, indiaDaysWindowSql, indiaMonthSql } from '@/database/india-time';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';
import { organizations, userCourseAssignments, userLessonCompletions, users } from '@/database/schema';

import { lastMonth, thisMonth, weeks } from './learner.constants';

export interface LearnerPointsRow {
  id: number;
  first_name: string;
  last_name: string;
  department: string | null;
  lessons: number;
  lessons_month: number;
  passed: number;
  passed_month: number;
  avg_score: number | null;
  courses_month: number;
}

export interface LessonMinutesRow {
  user_id: number;
  all_time: number;
  this_month: number;
  last_month: number;
  w1: number;
  w2: number;
  w3: number;
  w4: number;
}

export interface ScormTimeRow {
  user_id: number;
  total_time: string | null;
  updated_at: string;
}

@Injectable()
export class LearnerRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * The actor's team: active learners in the SAME department, in the same
   * organization, with their learning figures — `specs/rbac.md` §3.5.
   *
   * The department is passed in from `ActorScope`, resolved server-side from
   * the caller's own row. It is never a request parameter: a scope a client can
   * name is a scope a client can widen.
   *
   * One query. The three figures are correlated aggregates rather than a
   * per-member round trip (§7.1), and the minutes expression is the same
   * "declared duration, credited on completion" rule as
   * `learning-hours` — writing a second definition here is exactly how the two
   * would come to disagree (§10.4).
   */
  /**
   * The manager's DIRECT REPORTS — everyone whose `manager_id` is them.
   *
   * Replaced `teamForDepartment` in `0033`. A department is a reporting
   * dimension, not a team: two managers in one department each saw the other's
   * people, and a manager could not have a report outside their own
   * department at all. `manager_id` says who reports to whom, so the query
   * says it too.
   *
   * No `role = 'learner'` filter any more either. A manager can manage a
   * trainer or another manager, and excluding them showed a team smaller than
   * the org chart says it is — a silent omission rather than an empty cell.
   */
  async directReports(organizationId: number, managerUserId: number) {
    return this.db.all<{
      id: number;
      first_name: string;
      last_name: string;
      department: string | null;
      job_role: string | null;
      assigned: number;
      completed: number;
      total_lessons: number;
      done_lessons: number;
      minutes: number;
      last_active_at: string | null;
      best_score: number | null;
      passes: number;
    }>(sql`
      SELECT u.id, u.first_name, u.last_name, u.department, u.job_role,
             (SELECT COUNT(*) FROM user_course_assignments a
               WHERE a.user_id = u.id) AS assigned,
             -- Completed by the ONE definition (course-complete.sql.ts), the
             -- same as the learner's own My Courses: a recorded completion
             -- (certificate on or off, any completion rule) or the default rule.
             (SELECT COUNT(*) FROM user_course_assignments a
               WHERE a.user_id = u.id
                 AND ${courseCompleteSql(sql`a.course_id`, sql`u.id`)}
             ) AS completed,
             -- Lesson counts, so "progress" here means what it means on the
             -- learner's own course cards. Course completion alone said 0% for
             -- someone three lessons into an eight-lesson course, which is the
             -- number a manager would act on — and it duplicated the
             -- completed/assigned column sitting next to it.
             COALESCE((
               SELECT COUNT(*)
                 FROM user_course_assignments a
                 JOIN course_modules cm ON cm.course_id = a.course_id
                 JOIN lessons l ON l.module_id = cm.id
                WHERE a.user_id = u.id AND l.is_active = 1 AND cm.is_active = 1
             ), 0) AS total_lessons,
             COALESCE((
               SELECT COUNT(*)
                 FROM user_lesson_completions ulc
                 JOIN lessons l ON l.id = ulc.lesson_id
                 JOIN course_modules cm ON cm.id = l.module_id
                WHERE ulc.user_id = u.id AND l.is_active = 1 AND cm.is_active = 1
                  AND EXISTS (SELECT 1 FROM user_course_assignments a
                               WHERE a.user_id = u.id AND a.course_id = cm.course_id)
             ), 0) AS done_lessons,
             COALESCE((
               SELECT SUM(COALESCE(l.duration_minutes, 0))
                 FROM user_lesson_completions c
                 JOIN lessons l ON l.id = c.lesson_id
                WHERE c.user_id = u.id
             ), 0) AS minutes,
             (SELECT MAX(c.completed_at) FROM user_lesson_completions c
               WHERE c.user_id = u.id) AS last_active_at,
             -- Best assessment score and whether they have ever passed one.
             -- The mock shows SCORE and PASS? as separate columns because
             -- they answer different questions: 88% with no pass means they
             -- scored well on something they have not yet cleared.
             (SELECT MAX(at.percentage) FROM user_assessment_attempts at
               WHERE at.user_id = u.id
                 AND at.organization_id = ${organizationId}) AS best_score,
             (SELECT COUNT(*) FROM user_assessment_attempts at
               WHERE at.user_id = u.id AND at.is_passed = 1
                 AND at.organization_id = ${organizationId}) AS passes
        FROM users u
       WHERE u.organization_id = ${organizationId}
         AND u.is_active = 1
         AND u.manager_id = ${managerUserId}
       ORDER BY u.first_name, u.last_name
    `);
  }

  /* ─────────────────────────────────────────────
     Shared aggregates — one query each, for ALL learners.

     These replace the legacy per-learner loops: the leaderboard ran six
     queries per learner (114 round trips for 19 learners), the dashboard and
     achievements each ran two per learner just to compute a rank, and the
     learner learning-hours page ran a query per learner PER WEEK.
  ───────────────────────────────────────────── */

  /** Lesson minutes per learner, bucketed by period — one query, seven buckets. */
  async lessonMinutesByPeriod(scope: OrgScope): Promise<LessonMinutesRow[]> {
    const [w1, w2, w3, w4] = weeks();
    return this.db.all<LessonMinutesRow>(sql`
      SELECT u.id AS user_id,
        COALESCE(SUM(l.duration_minutes), 0) AS all_time,
        COALESCE(SUM(CASE WHEN ${indiaMonthSql(sql`c.completed_at`)} = ${thisMonth()}
                     THEN l.duration_minutes ELSE 0 END), 0) AS this_month,
        COALESCE(SUM(CASE WHEN ${indiaMonthSql(sql`c.completed_at`)} = ${lastMonth()}
                     THEN l.duration_minutes ELSE 0 END), 0) AS last_month,
        COALESCE(SUM(CASE WHEN ${indiaDaysWindowSql(sql`c.completed_at`, w1.start, w1.end)}
                     THEN l.duration_minutes ELSE 0 END), 0) AS w1,
        COALESCE(SUM(CASE WHEN ${indiaDaysWindowSql(sql`c.completed_at`, w2.start, w2.end)}
                     THEN l.duration_minutes ELSE 0 END), 0) AS w2,
        COALESCE(SUM(CASE WHEN ${indiaDaysWindowSql(sql`c.completed_at`, w3.start, w3.end)}
                     THEN l.duration_minutes ELSE 0 END), 0) AS w3,
        COALESCE(SUM(CASE WHEN ${indiaDaysWindowSql(sql`c.completed_at`, w4.start, w4.end)}
                     THEN l.duration_minutes ELSE 0 END), 0) AS w4
      FROM users u
      LEFT JOIN user_lesson_completions c ON c.user_id = u.id
      LEFT JOIN lessons l ON l.id = c.lesson_id
      WHERE u.role = 'learner' AND ${orgScope('u', scope)}
      GROUP BY u.id
    `);
  }

  /**
   * All SCORM tracking rows. `total_time` is an ISO 8601 duration string, so it
   * cannot be summed in SQL — one query fetches the rows and the service
   * buckets them, rather than querying per learner per period.
   */
  async scormTimes(scope: OrgScope): Promise<ScormTimeRow[]> {
    return this.db.all<ScormTimeRow>(sql`
      SELECT st.user_id, st.total_time, st.updated_at
      FROM scorm_tracking st
      WHERE st.total_time IS NOT NULL
        AND ${orgScope('st', scope)}
    `);
  }

  async allLearnerProfiles(scope: OrgScope) {
    return this.db.all<{
      id: number;
      first_name: string;
      last_name: string;
      department: string | null;
    }>(sql`
      SELECT u.id, u.first_name, u.last_name, u.department
      FROM users u
      WHERE u.role = 'learner' AND ${orgScope('u', scope)}
    `);
  }

  /**
   * Other learners assigned to a course this learner is also assigned to —
   * the dashboard's "Learning with you" peers.
   *
   * One shared course per peer (the most recently assigned of the shared
   * ones, via DISTINCT ON), then the peers ordered by that recency and
   * capped. Session companion trainings (§10.7) and external-certification
   * courses (§10.26) are excluded, the same way every other course surface
   * excludes them — "the same course" means a real course, not a sitting.
   * The peer is org-scoped (`u`), so this never names another tenant's people.
   */
  /**
   * The distinct LOCAL days this learner learned (`learningDaysSql`: a lesson,
   * an assessment, video watched or SCORM time) within the window, newest first. The service folds
   * them into a consecutive-day streak. Timestamps are grouped in SQL by their
   * India day (`indiaDaySql`); the window keeps it to one small scan.
   */
  async activityDates(scope: OrgScope, userId: number, sinceDays: number) {
    return this.db.all<{ day: string }>(sql`
      SELECT DISTINCT day::text AS day FROM (${learningDaysSql(scope, sinceDays, userId)}) d
      ORDER BY day DESC
    `);
  }

  /**
   * The first lesson the learner has NOT completed in each assigned course, in
   * the course's own order (module, then lesson), so Home's play button opens
   * that lesson instead of the course page. One query for every course
   * (DISTINCT ON), never one per course. The assignment row carries the
   * tenancy check; a completed course has no row here.
   */
  async nextLessons(scope: OrgScope, userId: number) {
    return this.db.all<{
      course_id: number;
      lesson_id: number;
      lesson_public_id: string | null;
      title: string | null;
      content_type: string | null;
      duration_minutes: number | null;
      resume_seconds: number | null;
      started: boolean;
    }>(sql`
      SELECT DISTINCT ON (cm.course_id)
             cm.course_id, l.id AS lesson_id, l.public_id AS lesson_public_id,
             l.title, l.content_type, l.duration_minutes,
             -- Where a video lesson was left (Home: "Resume from 15:12"), and
             -- whether this lesson was opened at all (video or SCORM), so the
             -- card says Resume vs Start from data, not from the course %.
             (SELECT lvp.last_position_seconds FROM lesson_video_progress lvp
               WHERE lvp.lesson_id = l.id AND lvp.user_id = ${userId}
                 AND lvp.organization_id = ${scope.organizationId}) AS resume_seconds,
             (EXISTS (SELECT 1 FROM lesson_video_progress lvp
                       WHERE lvp.lesson_id = l.id AND lvp.user_id = ${userId}
                         AND lvp.organization_id = ${scope.organizationId}
                         AND (lvp.watched_seconds > 0 OR lvp.last_position_seconds > 0))
              OR (l.scorm_package_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM scorm_tracking st
                     WHERE st.package_id = l.scorm_package_id AND st.user_id = ${userId}
                       AND st.organization_id = ${scope.organizationId}))) AS started
        FROM user_course_assignments a
        JOIN course_modules cm ON cm.course_id = a.course_id AND cm.is_active = 1
        JOIN lessons l ON l.module_id = cm.id AND l.is_active = 1
       WHERE a.user_id = ${userId} AND ${orgScope('a', scope)}
         AND NOT EXISTS (
               SELECT 1 FROM user_lesson_completions ulc
                WHERE ulc.lesson_id = l.id AND ulc.user_id = ${userId})
         -- A SCORM lesson its package reports finished is done, as on the
         -- course page (lessonsWithStatus), so it is never offered as next.
         AND NOT (l.content_type = 'scorm' AND l.scorm_package_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM scorm_tracking st
                WHERE st.package_id = l.scorm_package_id AND st.user_id = ${userId}
                  AND (st.completion_status = 'completed' OR st.lesson_status IN ('passed', 'completed'))))
       ORDER BY cm.course_id, cm.sort_order, cm.created_at, l.sort_order, l.created_at
    `);
  }

  async coEnrolledPeers(scope: OrgScope, userId: number, limit: number) {
    return this.db.all<{
      id: number;
      first_name: string;
      last_name: string;
      avatar_url: string | null;
      course_name: string;
    }>(sql`
      SELECT p.id, p.first_name, p.last_name, p.avatar_url, p.course_name
      FROM (
        SELECT DISTINCT ON (u.id)
               u.id, u.first_name, u.last_name, u.avatar_url,
               c.name AS course_name, mine.assigned_at AS shared_at
        FROM user_course_assignments mine
        JOIN user_course_assignments theirs
          ON theirs.course_id = mine.course_id AND theirs.user_id <> mine.user_id
        JOIN users u
          ON u.id = theirs.user_id AND u.role = 'learner' AND u.is_active = 1
        JOIN courses c ON c.id = mine.course_id
        WHERE mine.user_id = ${userId}
          AND c.session_id IS NULL
          AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL
          AND ${orgScope('u', scope)}
        ORDER BY u.id, mine.assigned_at DESC
      ) p
      ORDER BY p.shared_at DESC
      LIMIT ${limit}
    `);
  }

  /**
   * The content types each of this learner's courses actually contains.
   *
   * Replaces a hard-coded map that covered course ids 1-4 and asserted things
   * the data contradicted — course 1 was labelled "eLearning / SCORM" while
   * every lesson in it was video, and any course beyond id 4 fell off the map
   * entirely.
   */
  async courseContentTypes(scope: OrgScope, userId: number) {
    return this.db.all<{ course_id: number; content_types: string }>(sql`
      SELECT cm.course_id,
             string_agg(DISTINCT l.content_type, ',') AS content_types
      FROM user_course_assignments uca
      JOIN course_modules cm ON cm.course_id = uca.course_id AND cm.is_active = 1
      JOIN lessons l ON l.module_id = cm.id AND l.is_active = 1
      WHERE uca.user_id = ${userId} AND ${orgScope('uca', scope)}
      GROUP BY cm.course_id
    `);
  }

  async findUser(scope: OrgScope, userId: number) {
    const rows = await this.db
      .select({
        id: users.id,
        first_name: users.firstName,
        last_name: users.lastName,
        department: users.department,
      })
      .from(users)
      .where(
        and(eq(users.id, userId), eq(users.organizationId, scope.organizationId)),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /** The organisation's stored yearly hours goal (0099), or null for the default. */
  async yearlyHoursGoal(organizationId: number): Promise<number | null> {
    const rows = await this.db
      .select({ v: organizations.yearlyHoursGoal })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    return rows[0]?.v ?? null;
  }

  /** The learner's own weekly goal in minutes (0099), or null for none. */
  async weeklyGoalMinutes(scope: OrgScope, userId: number): Promise<number | null> {
    const rows = await this.db
      .select({ v: users.weeklyGoalMinutes })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.organizationId, scope.organizationId)))
      .limit(1);
    return rows[0]?.v ?? null;
  }

  async setWeeklyGoalMinutes(scope: OrgScope, userId: number, minutes: number | null) {
    await this.db
      .update(users)
      .set({ weeklyGoalMinutes: minutes })
      .where(and(eq(users.id, userId), eq(users.organizationId, scope.organizationId)));
  }

  /* ─────────────────────────────────────────────
     Course lists
  ───────────────────────────────────────────── */

  /** Assigned courses with lesson counts and last activity — one query. */
  async assignedCourses(scope: OrgScope, userId: number) {
    return this.db.all<{
      enrollment_id: number;
      self_enrolled: boolean | null;
      assigned_at: string;
      /** The due date L&D set when assigning (YYYY-MM-DD), or null. */
      due_date: string | null;
      course_id: number;
      course_public_id: string | null;
      name: string;
      description: string | null;
      thumbnail_url: string | null;
      category: string | null;
      is_mandatory: number;
      modules_count: number;
      total_lessons: number;
      completed_lessons: number;
      /** Sum of partial progress (0..1 each) for IN-PROGRESS SCORM lessons. */
      scorm_partial: number;
      /** The same partial progress in minutes (progress_measure x lesson minutes). */
      scorm_partial_minutes: number;
      video_partial_minutes: number;
      completed_minutes: number;
      total_minutes: number;
      last_activity: string | null;
      best_score: number | null;
      passing_score: number | null;
      has_passed: number | null;
      has_completion_rule: boolean;
      completion_recorded: boolean;
      course_completed_at: string | null;
      passed_at: string | null;
      assessment_count: number;
      certificate_id: number | null;
      certificate_public_id: string | null;
      passed_assessments: number;
      /** Best PASSING score per passed assessment — what `courseReward` tiers. */
      best_passed_scores: number[] | null;
      session_id: number | null;
      session_type: string | null;
      trainer: string | null;
      venue_url: string | null;
      session_department: string | null;
      session_date: string | null;
      session_start_time: string | null;
      session_end_time: string | null;
      session_status: string | null;
      external_certification_id: number | null;
      source_journey_id: number | null;
      /** Due-date lock (0098): stored date passed and course unfinished. */
      overdue_locked: boolean;
      ext_used: number;
      ext_pending: boolean;
      ext_latest_status: string | null;
      /** When the pending request for more time was sent, if one is pending. */
      ext_pending_at: string | null;
    }>(sql`
      SELECT uca.id AS enrollment_id, uca.assigned_at, uca.due_date,
        -- Self-enrolled: the learner is recorded as their own assigner (Catalogue).
        (uca.assigned_by IS NOT NULL AND uca.assigned_by = uca.user_id) AS self_enrolled,
        ${overdueLockedSql('uca', 'c')} AS overdue_locked,
        ${extensionSummarySql('uca')},
        c.id AS course_id, c.public_id AS course_public_id,
        c.name, c.description, c.thumbnail_url,
        c.category, c.is_mandatory,
        c.session_id,
        -- WHAT KIND of learning this row is, for the caller that splits them.
        -- A session's companion training (§10.7) and an approved external
        -- certification (§10.26) are both real courses with real hours, and
        -- both are the wrong thing to list under "Courses" — one belongs to a
        -- sitting the learner attended, the other to training this platform
        -- never delivered. source_journey_id says a LEARNING PATH put the
        -- row there (§10.11), which is a fact about the assignment rather
        -- than about the course.
        c.external_certification_id,
        uca.source_journey_id,
        -- Modules, not lessons: the learner card reports the same three facts
        -- the admin library card does, and a module is the unit both count.
        (SELECT COUNT(*)::int FROM course_modules cm
          WHERE cm.course_id = c.id AND cm.is_active = 1) AS modules_count,
        s.session_type, s.trainer, s.venue_url, s.department AS session_department,
        s.date AS session_date, s.start_time AS session_start_time,
        s.end_time AS session_end_time, s.status AS session_status,
        (SELECT COUNT(*) FROM lessons l
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = c.id AND l.is_active = 1
           AND cm.is_active = 1) AS total_lessons,
        -- The same lesson set as total_lessons (active lessons in active
        -- modules), so done can never count a lesson the total does not.
        (SELECT COUNT(*) FROM user_lesson_completions ulc
         JOIN lessons l ON l.id = ulc.lesson_id
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = c.id AND ulc.user_id = ${userId}
           AND l.is_active = 1 AND cm.is_active = 1) AS completed_lessons,
        -- Partial credit for SCORM lessons the learner has STARTED but not
        -- finished: each contributes its 0..1 progress_measure (§0048). Only
        -- lessons not yet completed, so this never double-counts a done lesson
        -- that is already in completed_lessons above.
        (SELECT COALESCE(SUM(st.progress_measure), 0)
           FROM lessons l
           JOIN course_modules cm ON cm.id = l.module_id
           JOIN scorm_tracking st ON st.package_id = l.scorm_package_id
             AND st.user_id = ${userId}
             AND st.organization_id = ${scope.organizationId}
          WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1
            AND l.content_type = 'scorm'
            AND st.progress_measure IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM user_lesson_completions ulc
               WHERE ulc.lesson_id = l.id AND ulc.user_id = ${userId}
            )) AS scorm_partial,
        -- The same partial credit in MINUTES (progress_measure x the lesson's
        -- declared minutes), so "min left" moves with the percentage.
        (SELECT COALESCE(SUM(st.progress_measure * COALESCE(l.duration_minutes, 0)), 0)
           FROM lessons l
           JOIN course_modules cm ON cm.id = l.module_id
           JOIN scorm_tracking st ON st.package_id = l.scorm_package_id
             AND st.user_id = ${userId}
             AND st.organization_id = ${scope.organizationId}
          WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1
            AND l.content_type = 'scorm'
            AND st.progress_measure IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM user_lesson_completions ulc
               WHERE ulc.lesson_id = l.id AND ulc.user_id = ${userId}
            )) AS scorm_partial_minutes,
        -- Minutes of the lessons done, over the SAME lesson set as
        -- total_minutes (learner audit 2026-12-14: a done lesson later made
        -- inactive used to be subtracted from a total that no longer held
        -- it, so "min left" disagreed with the lesson list).
        (SELECT COALESCE(SUM(l.duration_minutes), 0) FROM user_lesson_completions ulc
         JOIN lessons l ON l.id = ulc.lesson_id
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = c.id AND ulc.user_id = ${userId}
           AND l.is_active = 1 AND cm.is_active = 1) AS completed_minutes,
        -- A video watched part-way counts its watched minutes (capped at the
        -- lesson's declared minutes) toward "min left", like SCORM above.
        (SELECT COALESCE(SUM(LEAST(COALESCE(vp.watched_seconds, 0) / 60.0, COALESCE(l.duration_minutes, 0))), 0)
           FROM lesson_video_progress vp
           JOIN lessons l ON l.id = vp.lesson_id
           JOIN course_modules cm ON cm.id = l.module_id
          WHERE cm.course_id = c.id AND vp.user_id = ${userId}
            AND ${orgScope('vp', scope)}
            AND l.is_active = 1 AND cm.is_active = 1
            AND NOT EXISTS (
              SELECT 1 FROM user_lesson_completions ulc
               WHERE ulc.lesson_id = l.id AND ulc.user_id = ${userId}
            )) AS video_partial_minutes,
        (SELECT COALESCE(SUM(l.duration_minutes), 0) FROM lessons l
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = c.id AND l.is_active = 1
           AND cm.is_active = 1) AS total_minutes,
        (SELECT MAX(ulc.completed_at) FROM user_lesson_completions ulc
         JOIN lessons l ON l.id = ulc.lesson_id
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = c.id AND ulc.user_id = ${userId}) AS last_activity,
        (SELECT MAX(t.percentage) FROM user_assessment_attempts t
         JOIN assessments a ON a.id = t.assessment_id
         WHERE a.course_id = c.id AND t.user_id = ${userId}) AS best_score,
        (SELECT MIN(a.passing_score) FROM assessments a
         WHERE a.course_id = c.id AND a.is_active = 1) AS passing_score,
        (SELECT MAX(t.is_passed) FROM user_assessment_attempts t
         JOIN assessments a ON a.id = t.assessment_id
         WHERE a.course_id = c.id AND t.user_id = ${userId}) AS has_passed,
        -- Custom completion rule (0108): such a course is completed only by
        -- its recorded completion, never by the lesson percentage.
        (c.completion_rule IS NOT NULL) AS has_completion_rule,
        -- A recorded completion (course-complete.sql.ts) is final for EVERY
        -- course, with or without a certificate or a rule.
        EXISTS (SELECT 1 FROM course_completions cc
                 WHERE cc.course_id = c.id AND cc.user_id = ${userId}
                   AND ${orgScope('cc', scope)}) AS completion_recorded,
        -- When it was completed by the ONE definition, NULL if it is not.
        ${courseCompletedAtSql(sql`c.id`, sql`${userId}::int`)} AS course_completed_at,
        -- When the course's assessment was first passed: with the last lesson
        -- done, the later of the two is the day the course was completed
        -- (completion waits for the pass), shown on a completed card.
        (SELECT MIN(t.submitted_at) FROM user_assessment_attempts t
         JOIN assessments a ON a.id = t.assessment_id
         WHERE a.course_id = c.id AND t.user_id = ${userId}
           AND t.is_passed = 1) AS passed_at,
        (SELECT COUNT(*) FROM assessments a
         WHERE a.course_id = c.id AND a.is_active = 1) AS assessment_count,
        -- The certificate for THIS course, if one was ever issued to them.
        -- Carried on the card so the Certificate button can appear only where
        -- it leads somewhere: a session training never auto-issues one
        -- (§10.7), so "completed" does not imply a certificate exists.
        -- A REVOKED one is excluded — it is not a thing to go and look at.
        (SELECT ct.id FROM certificates ct
          WHERE ct.course_id = c.id AND ct.user_id = ${userId}
            AND ct.organization_id = ${scope.organizationId}
            AND ct.is_revoked = 0
          ORDER BY ct.issued_at DESC LIMIT 1) AS certificate_id,
        -- The same certificate's PUBLIC uuid, for the deep link on the card
        -- (?certificate=<uuid>) so it never names the sequential id (0046).
        (SELECT ct.public_id FROM certificates ct
          WHERE ct.course_id = c.id AND ct.user_id = ${userId}
            AND ct.organization_id = ${scope.organizationId}
            AND ct.is_revoked = 0
          ORDER BY ct.issued_at DESC LIMIT 1) AS certificate_public_id,
        -- DISTINCT, matching LeaderboardRepository.standings: re-passing an
        -- assessment already passed pays nothing, so the card must not count
        -- it as progress toward the course's total either.
        (SELECT COUNT(DISTINCT t.assessment_id) FROM user_assessment_attempts t
         JOIN assessments a ON a.id = t.assessment_id
         WHERE a.course_id = c.id AND t.user_id = ${userId}
           AND t.is_passed = 1) AS passed_assessments,
        -- One best passing score per assessment, so the card can price each
        -- with the same tier rule the leaderboard pays (points.ts).
        (SELECT array_agg(bp.best) FROM (
           SELECT MAX(t.percentage) AS best FROM user_assessment_attempts t
           JOIN assessments a ON a.id = t.assessment_id
           WHERE a.course_id = c.id AND t.user_id = ${userId}
             AND t.is_passed = 1
           GROUP BY t.assessment_id) bp) AS best_passed_scores
      FROM user_course_assignments uca
      -- xAPI External completions (0090) have their own tab, not a row here
      -- (owner decision X2): their companion course is left out.
      JOIN courses c ON c.id = uca.course_id AND c.is_active = 1 AND c.xapi_completion_id IS NULL
      LEFT JOIN sessions s ON s.id = c.session_id
      WHERE uca.user_id = ${userId} AND ${orgScope('uca', scope)}
      ORDER BY uca.assigned_at ASC
    `);
  }

  /* ─────────────────────────────────────────────
     Course detail
  ───────────────────────────────────────────── */

  /**
   * The entitlement check: this and `findAssignment` are the driving
   * assignment row every later query in a course/lesson flow leans on. Once
   * an assignment matching (scope, userId, courseId) is confirmed, the
   * courseId is known to belong to this org and the rest of the flow
   * (`findActiveCourse`, `activeModules`, `lessonsWithStatus`, ...) does not
   * re-check it.
   */
  async isAssigned(scope: OrgScope, userId: number, courseId: number): Promise<boolean> {
    const rows = await this.db
      .select({ id: userCourseAssignments.id })
      .from(userCourseAssignments)
      .where(
        and(
          eq(userCourseAssignments.userId, userId),
          eq(userCourseAssignments.courseId, courseId),
          eq(userCourseAssignments.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async findAssignment(scope: OrgScope, userId: number, courseId: number) {
    const rows = await this.db
      .select()
      .from(userCourseAssignments)
      .where(
        and(
          eq(userCourseAssignments.userId, userId),
          eq(userCourseAssignments.courseId, courseId),
          eq(userCourseAssignments.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Deliberately NOT scoped: called only after `findAssignment` has already
   * confirmed this courseId belongs to `scope` (the driving assignment row).
   * Re-checking here would be a redundant predicate on an already-verified id.
   */
  /**
   * The course an Admin previews (§10.64): in scope, published OR draft, and
   * archived too, so a course can be audited before it is published. The
   * query root of the preview, so it carries the tenancy check itself.
   */
  async findCourseForPreview(scope: OrgScope, courseId: number) {
    const rows = await this.db.all<Record<string, unknown> & { id: number }>(sql`
      SELECT c.* FROM courses c
      WHERE c.id = ${courseId} AND ${contentScope('c', scope)}
    `);
    return rows[0] ?? null;
  }

  async findActiveCourse(courseId: number) {
    const rows = await this.db.all(sql`
      SELECT * FROM courses WHERE id = ${courseId} AND is_active = 1
    `);
    return rows[0] ?? null;
  }

  /**
   * `activeModules`, `lessonsWithStatus`, `courseAssessments` and
   * `latestAttemptsForCourse` all key off `courseId` alone, same reasoning as
   * `findActiveCourse` above: the caller (`courseDetail`) only reaches them
   * after `findAssignment` has verified this courseId is in `scope`.
   */
  async activeModules(courseId: number) {
    return this.db.all<Record<string, unknown> & { id: number }>(sql`
      SELECT * FROM course_modules
      WHERE course_id = ${courseId} AND is_active = 1
      ORDER BY sort_order, created_at
    `);
  }

  /**
   * Every active lesson in a course with its completion state, in ONE query.
   * A lesson counts as complete via `user_lesson_completions` OR via SCORM
   * tracking (which covers data written before lessons were auto-marked).
   * The legacy handler ran this once per module inside a loop.
   */
  async lessonsWithStatus(courseId: number, userId: number) {
    return this.db.all<Record<string, unknown> & {
      id: number;
      module_id: number;
      progress_status: string;
    }>(sql`
      SELECT l.*,
        cm.title AS module_title,
        CASE
          WHEN ulc.id IS NOT NULL THEN 'completed'
          WHEN (l.content_type = 'scorm' AND l.scorm_package_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM scorm_tracking st
                  WHERE st.package_id = l.scorm_package_id AND st.user_id = ${userId}
                    AND (st.completion_status = 'completed'
                         OR st.lesson_status IN ('passed', 'completed'))
                )) THEN 'completed'
          ELSE 'not_started'
        END AS progress_status
      FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      LEFT JOIN user_lesson_completions ulc
        ON ulc.lesson_id = l.id AND ulc.user_id = ${userId}
      WHERE cm.course_id = ${courseId} AND l.is_active = 1 AND cm.is_active = 1
      ORDER BY cm.sort_order, cm.created_at, l.sort_order, l.created_at
    `);
  }

  async courseAssessments(courseId: number, userId: number, includeNotLive = false) {
    return this.db.all<Record<string, unknown> & { id: number }>(sql`
      SELECT a.*,
        (SELECT COUNT(*) FROM assessment_questions
         WHERE assessment_id = a.id) AS questions_count,
        (SELECT COUNT(*) FROM user_assessment_attempts
         WHERE assessment_id = a.id AND user_id = ${userId}) AS attempt_count,
        (SELECT MAX(percentage) FROM user_assessment_attempts
         WHERE assessment_id = a.id AND user_id = ${userId}) AS best_score,
        -- Whether this one assessment has EVER been passed, which is what the
        -- points model pays for (once, however many attempts it took). Best
        -- score cannot answer it: the passing mark is per assessment.
        (SELECT MAX(is_passed) FROM user_assessment_attempts
         WHERE assessment_id = a.id AND user_id = ${userId}) AS has_passed
      FROM assessments a
      WHERE a.course_id = ${courseId}
        AND (a.is_active = 1 OR ${includeNotLive})
      ORDER BY a.created_at
    `);
  }

  /** Latest attempt per assessment for this course — one query, not one per row. */
  async latestAttemptsForCourse(courseId: number, userId: number) {
    return this.db.all<{
      assessment_id: number;
      percentage: number;
      is_passed: number;
      submitted_at: string;
    }>(sql`
      SELECT t.assessment_id, t.percentage, t.is_passed, t.submitted_at
      FROM user_assessment_attempts t
      JOIN assessments a ON a.id = t.assessment_id
      WHERE a.course_id = ${courseId} AND t.user_id = ${userId}
        AND t.submitted_at = (
          SELECT MAX(t2.submitted_at) FROM user_assessment_attempts t2
          WHERE t2.assessment_id = t.assessment_id AND t2.user_id = ${userId}
        )
    `);
  }

  /* ─────────────────────────────────────────────
     Lesson detail
  ───────────────────────────────────────────── */

  /**
   * The driving row for the lesson-detail flow — unlike `findActiveCourse`
   * this runs BEFORE any assignment check, so it is the query root that has
   * to enforce tenancy itself. Scoping directly on `lessons.organization_id`
   * makes a lessonId from another org resolve to no rows, which the caller
   * reads as 404 rather than the 403 it would otherwise throw for "not
   * assigned" — the correct code per the cross-org access rule.
   */
  /**
   * `live` (the learner read, D10 of the AI tutor plan, 2026-12-12): the
   * lesson's module must be active and its course published, the same
   * conditions the course page applies (`findActiveCourse`, `activeModules`).
   * An archived course stays open — people already on it keep it (CONTEXT.md
   * "Archived"). The Admin preview passes `live = false` to see drafts.
   */
  async findLessonWithModule(scope: OrgScope, lessonId: number, live = false) {
    const rows = await this.db.all<{
      id: number;
      module_id: number;
      title: string;
      description: string | null;
      content_type: string;
      content_url: string | null;
      video_key: string | null;
      caption_key: string | null;
      document_key: string | null;
      document_name: string | null;
      document_mime: string | null;
      document_size_bytes: number | null;
      scorm_package_id: number | null;
      duration_minutes: number | null;
      body_html: string | null;
      completion_method: string | null;
      completion_threshold: number | null;
      sort_order: number;
      module_title: string;
      course_id: number;
      course_name: string | null;
      course_public_id: string | null;
      module_sort_order: number;
      session_id: number | null;
      session_type: string | null;
      trainer: string | null;
      venue_url: string | null;
      session_date: string | null;
      start_time: string | null;
      end_time: string | null;
      session_status: string | null;
      scorm_package_public_id: string | null;
      public_id: string | null;
    }>(sql`
      SELECT l.*, cm.title AS module_title, cm.course_id,
             c.name AS course_name, c.public_id AS course_public_id,
             cm.sort_order AS module_sort_order,
             s.id AS session_id, s.session_type, s.trainer, s.venue_url,
             s.date AS session_date, s.start_time, s.end_time,
             s.status AS session_status,
             sp.public_id AS scorm_package_public_id
      FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      LEFT JOIN courses c ON c.id = cm.course_id
      LEFT JOIN sessions s ON s.id = c.session_id
      LEFT JOIN scorm_packages sp ON sp.id = l.scorm_package_id
      WHERE l.id = ${lessonId} AND l.is_active = 1 AND ${contentScope('l', scope)}
        ${live ? sql`AND cm.is_active = 1 AND c.is_active = 1` : sql``}
    `);
    return rows[0] ?? null;
  }

  /**
   * A lesson's supporting resources.
   *
   * `file_key` is deliberately NOT selected: the learner never sees a storage
   * key. Opening an uploaded resource goes through
   * `GET /learner/resources/:id/url`, which signs it per click.
   *
   * Not scoped: only reached after `findLessonWithModule` + `isAssigned` have
   * already verified this lessonId is in `scope`.
   */
  async lessonResources(lessonId: number) {
    return this.db.all<{
      id: number;
      title: string;
      resource_type: string;
      source: string;
      file_name: string | null;
      file_size_bytes: number | null;
      mime_type: string | null;
      url: string | null;
    }>(sql`
      SELECT id, title, resource_type, source, file_name, file_size_bytes,
             mime_type, url
      FROM lesson_resources
      WHERE lesson_id = ${lessonId}
      ORDER BY sort_order, id
    `);
  }

  /**
   * A course's course-wide files (0110), for the course page. Same columns
   * and the same reasoning as `lessonResources` above: no `file_key`, and not
   * scoped because it is only reached after the course has been verified in
   * scope (assignment for a learner, `findCourseForPreview` for an Admin).
   * Opening one goes through `GET /learner/course-resources/:id/url`.
   */
  async courseResources(courseId: number) {
    return this.db.all<{
      id: number;
      title: string;
      resource_type: string;
      source: string;
      file_name: string | null;
      file_size_bytes: number | null;
      mime_type: string | null;
      url: string | null;
    }>(sql`
      SELECT id, title, resource_type, source, file_name, file_size_bytes,
             mime_type, url
      FROM course_resources
      WHERE course_id = ${courseId}
      ORDER BY sort_order, id
    `);
  }

  /** Same reasoning as `findLessonWithModule`: the driving row for `completeLesson`. */
  async findLessonCourse(scope: OrgScope, lessonId: number) {
    const rows = await this.db.all<{
      id: number;
      module_id: number;
      course_id: number;
      content_type: string;
      completion_method: string | null;
      completion_threshold: number | null;
      video_duration_seconds: number | null;
    }>(sql`
      SELECT l.id, l.module_id, l.content_type, cm.course_id,
             l.completion_method, l.completion_threshold, l.video_duration_seconds
      FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      JOIN courses c ON c.id = cm.course_id
      WHERE l.id = ${lessonId} AND ${contentScope('l', scope)}
        AND l.is_active = 1 AND cm.is_active = 1 AND c.is_active = 1
    `);
    return rows[0] ?? null;
  }

  /**
   * What a completion method reads (0107): best watch time and minutes since
   * the learner first opened the lesson. Activity, so the learner's org.
   */
  async completionProgress(scope: OrgScope, userId: number, lessonId: number) {
    const rows = await this.db.all<{ watched_seconds: number | null; minutes_open: number | null }>(sql`
      SELECT
        (SELECT vp.watched_seconds FROM lesson_video_progress vp
          WHERE vp.user_id = ${userId} AND vp.lesson_id = ${lessonId}
            AND ${orgScope('vp', scope)}) AS watched_seconds,
        (SELECT EXTRACT(EPOCH FROM (now() - lv.first_opened_at)) / 60 FROM lesson_views lv
          WHERE lv.user_id = ${userId} AND lv.lesson_id = ${lessonId}
            AND ${orgScope('lv', scope)}) AS minutes_open
    `);
    const row = rows[0];
    return {
      watchedSeconds: Number(row?.watched_seconds ?? 0),
      minutesSinceFirstOpen: row?.minutes_open === null || row?.minutes_open === undefined
        ? null
        : Number(row.minutes_open),
    };
  }

  /** First open of a lesson by a learner (0107). Later opens change nothing. */
  async recordLessonView(scope: OrgScope, userId: number, lessonId: number): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO lesson_views (organization_id, user_id, lesson_id)
      VALUES (${scope.organizationId}, ${userId}, ${lessonId})
      ON CONFLICT (user_id, lesson_id) DO NOTHING
    `);
  }

  /** `user_lesson_completions` is an activity row — it takes the learner's org. */
  async markLessonComplete(
    scope: OrgScope,
    userId: number,
    lessonId: number,
  ): Promise<void> {
    await this.db
      .insert(userLessonCompletions)
      .values({ organizationId: scope.organizationId, userId, lessonId })
      .onConflictDoNothing();
  }

  /* ─────────────────────────────────────────────
     Activity feeds
  ───────────────────────────────────────────── */

  async lessonEvents(scope: OrgScope, userId: number, limit: number) {
    return this.db.all<{
      event_time: string;
      title: string;
      course_name: string;
    }>(sql`
      SELECT ulc.completed_at AS event_time, l.title, c.name AS course_name
      FROM user_lesson_completions ulc
      JOIN lessons l ON l.id = ulc.lesson_id
      JOIN course_modules cm ON cm.id = l.module_id
      JOIN courses c ON c.id = cm.course_id
      WHERE ulc.user_id = ${userId} AND ${orgScope('ulc', scope)}
      ORDER BY ulc.completed_at DESC LIMIT ${limit}
    `);
  }

  async assessmentEvents(
    scope: OrgScope,
    userId: number,
    limit: number,
    passedOnly = false,
  ) {
    const passedFilter = passedOnly ? sql`AND t.is_passed = 1` : sql``;
    return this.db.all<{
      event_time: string;
      title: string;
      course_name: string;
      is_passed: number;
    }>(sql`
      SELECT t.submitted_at AS event_time, a.title, c.name AS course_name, t.is_passed
      FROM user_assessment_attempts t
      JOIN assessments a ON a.id = t.assessment_id
      JOIN courses c ON c.id = a.course_id
      WHERE t.user_id = ${userId} AND ${orgScope('t', scope)} ${passedFilter}
      ORDER BY t.submitted_at DESC LIMIT ${limit}
    `);
  }

  async assignmentEvents(scope: OrgScope, userId: number, limit: number) {
    return this.db.all<{ event_time: string; title: string }>(sql`
      SELECT uca.assigned_at AS event_time, c.name AS title
      FROM user_course_assignments uca
      JOIN courses c ON c.id = uca.course_id
      WHERE uca.user_id = ${userId} AND ${orgScope('uca', scope)}
      ORDER BY uca.assigned_at DESC LIMIT ${limit}
    `);
  }

  async scormEvents(scope: OrgScope, userId: number, limit: number) {
    return this.db.all<{
      event_time: string;
      title: string;
      course_name: string;
      lesson_status: string | null;
      completion_status: string | null;
    }>(sql`
      SELECT st.updated_at AS event_time, sp.title,
             COALESCE(c.name, sp.title) AS course_name,
             st.lesson_status, st.completion_status
      FROM scorm_tracking st
      JOIN scorm_packages sp ON sp.id = st.package_id
      LEFT JOIN courses c ON c.id = sp.course_id
      WHERE st.user_id = ${userId} AND ${orgScope('st', scope)}
      ORDER BY st.updated_at DESC LIMIT ${limit}
    `);
  }

  async recentAttempts(scope: OrgScope, userId: number, limit: number) {
    return this.db.all(sql`
      SELECT t.*, a.title AS assessment_title, c.name AS course_name
      FROM user_assessment_attempts t
      JOIN assessments a ON a.id = t.assessment_id
      JOIN courses c ON c.id = a.course_id
      WHERE t.user_id = ${userId} AND ${orgScope('t', scope)}
      ORDER BY t.submitted_at DESC LIMIT ${limit}
    `);
  }

  async allAttempts(scope: OrgScope, userId: number) {
    return this.db.all<{
      assessment_title: string;
      course_name: string;
      score: number;
      is_passed: number;
      submitted_at: string;
    }>(sql`
      SELECT a.title AS assessment_title, c.name AS course_name,
             t.percentage AS score, t.is_passed, t.submitted_at
      FROM user_assessment_attempts t
      JOIN assessments a ON a.id = t.assessment_id
      JOIN courses c ON c.id = a.course_id
      WHERE t.user_id = ${userId} AND ${orgScope('t', scope)}
      ORDER BY t.submitted_at DESC
    `);
  }

  /* ─────────────────────────────────────────────
     Progress page extras
  ───────────────────────────────────────────── */

  /** SCORM tracking rows for the learner's assigned courses, with course id. */
  async scormForAssignedCourses(scope: OrgScope, userId: number) {
    return this.db.all<{
      course_id: number;
      lesson_status: string | null;
      completion_status: string | null;
      success_status: string | null;
      score_raw: number | null;
      score_max: number | null;
      total_time: string | null;
      progress_measure: number | null;
      cmi_data: string | null;
    }>(sql`
      SELECT cm.course_id, st.lesson_status, st.completion_status,
             st.success_status, st.score_raw, st.score_max,
             st.total_time, st.progress_measure, st.cmi_data
      FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      LEFT JOIN scorm_tracking st
        ON st.package_id = l.scorm_package_id AND st.user_id = ${userId}
      WHERE l.content_type = 'scorm' AND l.scorm_package_id IS NOT NULL
        AND l.is_active = 1 AND cm.is_active = 1
        AND ${contentScope('l', scope)}
        AND cm.course_id IN (
          SELECT course_id FROM user_course_assignments
          WHERE user_id = ${userId} AND organization_id = ${scope.organizationId}
        )
    `);
  }

  /**
   * Per-course lesson totals counting SCORM completion as done — mirrors the
   * legacy progress query, for every assigned course at once.
   */
  async courseLessonProgress(scope: OrgScope, userId: number) {
    return this.db.all<{
      course_id: number;
      total: number;
      done: number;
    }>(sql`
      SELECT cm.course_id,
        COUNT(l.id) AS total,
        SUM(CASE WHEN
          l.id IN (SELECT lesson_id FROM user_lesson_completions WHERE user_id = ${userId})
          OR (l.content_type = 'scorm' AND l.scorm_package_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM scorm_tracking st
                WHERE st.package_id = l.scorm_package_id AND st.user_id = ${userId}
                  AND (st.completion_status = 'completed'
                       OR st.lesson_status IN ('passed', 'completed'))
              ))
          THEN 1 ELSE 0 END) AS done
      FROM course_modules cm
      JOIN lessons l ON l.module_id = cm.id AND l.is_active = 1
      WHERE cm.is_active = 1
        AND ${contentScope('cm', scope)}
        AND cm.course_id IN (
          SELECT course_id FROM user_course_assignments
          WHERE user_id = ${userId} AND organization_id = ${scope.organizationId}
        )
      GROUP BY cm.course_id
    `);
  }

  /** Hours per course for this month — powers the training-mode breakdown. */
  async monthlyHoursByCourse(scope: OrgScope, userId: number, month: string) {
    return this.db.all<{ course_id: number; hrs: number }>(sql`
      SELECT cm.course_id,
             COALESCE(ROUND(SUM(l.duration_minutes) / 60.0, 1), 0) AS hrs
      FROM user_lesson_completions ulc
      JOIN lessons l ON l.id = ulc.lesson_id
      JOIN course_modules cm ON cm.id = l.module_id
      WHERE ulc.user_id = ${userId} AND ${orgScope('ulc', scope)}
        AND ${indiaMonthSql(sql`ulc.completed_at`)} = ${month}
      GROUP BY cm.course_id
    `);
  }

  /**
   * The bonus the organisation's live learning paths pay on completion, as a
   * range, for "How you earn points" (learner audit 2026-12-14). Paths of the
   * org and the platform, active, paying something.
   */
  async pathBonusRange(scope: OrgScope): Promise<{ min: number | null; max: number | null; paths: number }> {
    const rows = await this.db.all<{ min: number | null; max: number | null; paths: number }>(sql`
      SELECT MIN(j.points_bonus)::int AS min, MAX(j.points_bonus)::int AS max, COUNT(*)::int AS paths
        FROM journeys j
       WHERE j.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
         AND j.is_active = 1 AND j.points_bonus > 0
    `);
    const r = rows[0];
    return { min: r?.min ?? null, max: r?.max ?? null, paths: Number(r?.paths ?? 0) };
  }

  /** Hours of learning done elsewhere (0130) in one India month, for the mode breakdown. */
  async monthlyExternalHours(scope: OrgScope, userId: number, month: string): Promise<number> {
    // completed_on is already an India calendar day: compare it with the
    // month's first day and the next month's first day, no zone involved.
    const [y, m] = month.split('-').map(Number);
    const first = `${month}-01`;
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const rows = await this.db.all<{ hrs: number }>(sql`
      SELECT COALESCE(SUM(e.minutes) / 60.0, 0) AS hrs
        FROM external_learning e
       WHERE e.user_id = ${userId} AND ${orgScope('e', scope)}
         AND e.completed_on >= ${first}::date AND e.completed_on < ${next}::date
    `);
    return Number(rows[0]?.hrs ?? 0);
  }

  /* ─────────────────────────────────────────────
     Password
  ───────────────────────────────────────────── */

  async findActiveWithPassword(scope: OrgScope, userId: number) {
    const rows = await this.db.all<{ id: number; password: string }>(sql`
      SELECT id, password FROM users u
      WHERE id = ${userId} AND is_active = 1 AND ${orgScope('u', scope)}
    `);
    return rows[0] ?? null;
  }

  async updatePassword(
    scope: OrgScope,
    userId: number,
    passwordHash: string,
  ): Promise<void> {
    await this.db
      .update(users)
      .set({ password: passwordHash })
      .where(
        and(eq(users.id, userId), eq(users.organizationId, scope.organizationId)),
      );
  }

  /**
   * Partial SCORM progress for ONE course — the sum of 0..1 progress_measure
   * over its in-progress (not completed) SCORM lessons (§0048). The course
   * detail header reads this so its progress bar agrees with the My Courses
   * card, which gets the same figure from `assignedCourses.scorm_partial`.
   */
  async scormPartialForCourse(
    scope: OrgScope,
    userId: number,
    courseId: number,
  ): Promise<number> {
    const rows = await this.db.all<{ partial: number }>(sql`
      SELECT COALESCE(SUM(st.progress_measure), 0) AS partial
        FROM lessons l
        JOIN course_modules cm ON cm.id = l.module_id
        JOIN scorm_tracking st ON st.package_id = l.scorm_package_id
          AND st.user_id = ${userId}
          AND st.organization_id = ${scope.organizationId}
       WHERE cm.course_id = ${courseId}
         AND l.is_active = 1 AND cm.is_active = 1
         AND l.content_type = 'scorm'
         AND st.progress_measure IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM user_lesson_completions ulc
            WHERE ulc.lesson_id = l.id AND ulc.user_id = ${userId}
         )
    `);
    return Number(rows[0]?.partial ?? 0);
  }
}
