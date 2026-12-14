import { Injectable } from '@nestjs/common';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';

import {
  type AvailabilityRefusal,
  SEAT_LOCK_NAMESPACE,
  seatRefusal,
  windowRefusal,
} from '@/common/course-availability';
import { type Database, DatabaseService } from '@/database/database.service';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';
import { journeyCourses, journeyEnrollments, journeys } from '@/database/schema';

import { courseCompleteSql } from './course-complete.sql';

/** A Drizzle transaction handle. */
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Raw-SQL row shape — snake_case, the same convention every sibling repository uses. */
export interface JourneySqlRow {
  id: number;
  organization_id: number;
  title: string;
  description: string | null;
  tag: string | null;
  skills: string | null;
  thumbnail_url: string | null;
  badge_label: string;
  badge_icon: string;
  points_bonus: number;
  due_within_days: number | null;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface JourneyStep {
  journeyCourseId: number;
  courseId: number;
  courseName: string;
  thumbnailUrl: string | null;
  sortOrder: number;
  isRequired: boolean;
  isComplete: boolean;
  /**
   * This learner's `user_course_assignments.source_journey_id` for this
   * course, or `null` when no assignment row exists at all (never assigned).
   * `NULL` on an existing row means "assigned directly" — always open (§4.3).
   */
  sourceJourneyId: number | null;
  hasAssignment: boolean;
  /** What the learner's step card reports beyond complete / not complete. */
  durationMinutes: number;
  lessonsTotal: number;
  lessonsDone: number;
  bestScore: number | null;
  hasPassed: boolean | null;
  dueDate: string | null;
  /** Comma-joined `lessons.content_type` for this course, or null. */
  contentTypes: string | null;
  /** Minutes of unfinished lessons (part-watched video counted). */
  minutesLeft: number;
  /** Active assessments on the course. */
  assessmentCount: number;
  /** Comma-joined `courses.tags` for this course, or null. */
  courseTags: string | null;
}

/** Either the caller-supplied learner ids, or an active department's learners. */
export type LearnerMatch =
  | { kind: 'ids'; userIds: number[] }
  | { kind: 'department'; department: string };

/**
 * A parenthesised, comma-joined integer list for `IN (...)`, built as
 * individually-bound params rather than one array parameter.
 *
 * Interpolating a plain JS array straight into a `sql` template (`IN
 * (${ids})`) looks right but is NOT the same as `sql.join`: Drizzle's `sql`
 * tag treats a bare array value as a single bound parameter, which Postgres
 * then receives as one array-typed value rather than a list of scalars —
 * `id IN ($1)` with `$1 = {4,5}` fails at runtime ("operator does not exist:
 * integer = record"), because `IN` wants a list of scalars, not one array
 * value. `sql.join` is what actually produces `($1, $2)`.
 */
function idList(ids: number[]): SQL {
  return sql`(${sql.join(ids.map((id) => sql`${id}::int`), sql`, `)})`;
}

@Injectable()
export class JourneysRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * The shared "is this course complete for this learner" rule
   * (`specs/learning-journeys.md` §4.1 — same definition
   * `CertificatesService.evaluate` applies): every active lesson complete, and
   * any ACTIVE assessment passed. Written as EXISTS/NOT EXISTS so it is a
   * single boolean expression that composes into a larger query rather than a
   * round trip of its own — every call site here uses it inside ONE
   * statement, never in a loop (§7.1, §7.2).
   */
  private courseCompleteExpr(courseIdExpr: SQL, userIdExpr: SQL): SQL {
    // The one shared definition (course-complete.sql.ts), which also honours a
    // course's custom completion rule (0108). This used to be a verbatim copy.
    return courseCompleteSql(courseIdExpr, userIdExpr);
  }

  /* ── Content: journeys ── */

  /** Same shape as `createJourney`/`updateJourney` (Drizzle, camelCase) — `CoursesRepository.findById` is the precedent for reads widened to content scope. */
  async findById(scope: OrgScope, journeyId: number) {
    const rows = await this.db
      .select()
      .from(journeys)
      .where(
        and(
          eq(journeys.id, journeyId),
          inArray(journeys.organizationId, [
            scope.organizationId,
            scope.platformOrganizationId,
          ]),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Paginated list with courses/learners counts, both correlated subqueries —
   * one query, no per-row follow-up (§7.1, §7.6).
   */
  async listForAdmin(
    scope: OrgScope,
    filters: {
      status?: 'active' | 'draft';
      archived?: boolean;
      limit: number;
      offset: number;
    },
  ) {
    const statusFilter =
      filters.status === 'active'
        ? sql`AND j.is_active = 1`
        : filters.status === 'draft'
          ? sql`AND j.is_active = 0`
          : sql``;

    // Archived and live are never mixed — the toggle swaps between two sets.
    // An archived path showing up in the builder's default view is the thing
    // archiving exists to prevent (§10.15, and 0019 said the same for courses).
    const archiveFilter = filters.archived
      ? sql`AND j.archived_at IS NOT NULL`
      : sql`AND j.archived_at IS NULL`;

    return this.db.all<
      JourneySqlRow & {
        courses_count: number;
        learners_count: number;
        completed_count: number;
        completion_pct: number;
        avg_score: number | null;
        archived_at: string | null;
      }
    >(sql`
      SELECT j.id, j.organization_id, j.title, j.description, j.tag, j.skills,
             j.thumbnail_url, j.badge_label, j.badge_icon, j.points_bonus,
             j.due_within_days,
             j.is_active, j.archived_at, j.created_at, j.updated_at,
             (SELECT COUNT(*) FROM journey_courses jc WHERE jc.journey_id = j.id) AS courses_count,
             -- ORG-SCOPED, unlike courses_count above it. A path is CONTENT and
             -- may be platform-owned (contentScope); an enrolment against it is
             -- ACTIVITY and belongs to exactly one tenant. §10.12 records what
             -- happens when a subquery forgets that.
             (SELECT COUNT(*) FROM journey_enrollments je
               WHERE je.journey_id = j.id AND ${orgScope('je', scope)}) AS learners_count,
             (SELECT COUNT(*) FROM journey_enrollments je2
               WHERE je2.journey_id = j.id AND je2.completed_at IS NOT NULL
                 AND ${orgScope('je2', scope)}) AS completed_count,
             -- Completion as a whole-number percentage, computed in SQL (§7.2)
             -- so the card and any future report read the same figure.
             COALESCE((
               SELECT ROUND(
                 COUNT(*) FILTER (WHERE je3.completed_at IS NOT NULL) * 100.0
                 / NULLIF(COUNT(*), 0)
               )::int
               FROM journey_enrollments je3
               WHERE je3.journey_id = j.id AND ${orgScope('je3', scope)}
             ), 0) AS completion_pct,
             -- Average best score across this org's learners on the path's
             -- courses. NULL when nobody has been scored — which the card
             -- renders as a dash rather than as 0%.
             (SELECT ROUND(AVG(a.percentage))::int
                FROM journey_courses jc2
                JOIN user_assessment_attempts a ON a.assessment_id IN (
                      SELECT ass.id FROM assessments ass WHERE ass.course_id = jc2.course_id)
               WHERE jc2.journey_id = j.id AND ${orgScope('a', scope)}) AS avg_score
      FROM journeys j
      WHERE ${contentScope('j', scope)} ${statusFilter} ${archiveFilter}
      ORDER BY j.created_at DESC
      LIMIT ${filters.limit} OFFSET ${filters.offset}
    `);
  }

  /** How many archived paths this org has — the toggle's badge. */
  async archivedCount(scope: OrgScope): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM journeys j
      WHERE ${contentScope('j', scope)} AND j.archived_at IS NOT NULL
    `);
    return Number(rows[0]?.n ?? 0);
  }

  async countForAdmin(
    scope: OrgScope,
    filters: { status?: 'active' | 'draft'; archived?: boolean },
  ): Promise<number> {
    const statusFilter =
      filters.status === 'active'
        ? sql`AND j.is_active = 1`
        : filters.status === 'draft'
          ? sql`AND j.is_active = 0`
          : sql``;

    // Must mirror listForAdmin's filter exactly, or the pager counts a set the
    // list is not showing.
    const archiveFilter = filters.archived
      ? sql`AND j.archived_at IS NOT NULL`
      : sql`AND j.archived_at IS NULL`;

    const rows = await this.db.all<{ total: number }>(sql`
      SELECT COUNT(*)::int AS total FROM journeys j
      WHERE ${contentScope('j', scope)} ${statusFilter} ${archiveFilter}
    `);
    return rows[0]?.total ?? 0;
  }

  /**
   * Bulk archive / restore.
   *
   * Scoped to `organization_id`, NOT `contentScope`: a platform-owned path is
   * readable by every tenant and must not be archivable by any of them. Same
   * predicate rule the course bulk endpoint follows (§10.12) — a request
   * naming ids that fail it simply affects fewer rows and reports the count,
   * rather than erroring on the first one.
   */
  async setArchived(
    scope: OrgScope,
    ids: number[],
    archived: boolean,
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE journeys j
         SET archived_at = ${archived ? sql`now()` : sql`NULL`},
             updated_at = now()
       WHERE j.id IN ${idList(ids)}
         AND j.organization_id = ${scope.organizationId}
      RETURNING j.id
    `);
    return rows.length;
  }

  /**
   * Bulk activate / move to draft.
   *
   * Activating is refused for an archived path: publishing something that is
   * meant to be out of circulation contradicts the archive, and the two
   * controls would fight each other on the next render.
   */
  async setActive(
    scope: OrgScope,
    ids: number[],
    active: boolean,
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const archivedGuard = active ? sql`AND j.archived_at IS NULL` : sql``;
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE journeys j
         SET is_active = ${active ? 1 : 0},
             updated_at = now()
       WHERE j.id IN ${idList(ids)}
         AND j.organization_id = ${scope.organizationId}
         ${archivedGuard}
      RETURNING j.id
    `);
    return rows.length;
  }

  /** Bulk delete. Org-owned only, for the reason `setArchived` gives. */
  async deleteMany(scope: OrgScope, ids: number[]): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.db.all<{ id: number }>(sql`
      DELETE FROM journeys j
       WHERE j.id IN ${idList(ids)}
         AND j.organization_id = ${scope.organizationId}
      RETURNING j.id
    `);
    return rows.length;
  }

  /** Ordered member courses for the admin detail/edit view. */
  async listCourses(scope: OrgScope, journeyId: number) {
    return this.db.all<{
      id: number;
      course_id: number;
      sort_order: number;
      is_required: number;
      course_name: string;
      thumbnail_url: string | null;
    }>(sql`
      SELECT jc.id, jc.course_id, jc.sort_order, jc.is_required,
             c.name AS course_name, c.thumbnail_url
      FROM journey_courses jc
      JOIN journeys j ON j.id = jc.journey_id
      JOIN courses c ON c.id = jc.course_id
      WHERE jc.journey_id = ${journeyId} AND ${contentScope('j', scope)}
      ORDER BY jc.sort_order ASC, jc.id ASC
    `);
  }

  /** `journeys` is content — takes the creating admin's own org (§3.1). */
  async createJourney(
    scope: OrgScope,
    values: Omit<typeof journeys.$inferInsert, 'organizationId'>,
  ): Promise<typeof journeys.$inferSelect> {
    const [created] = await this.db
      .insert(journeys)
      .values({ ...values, organizationId: scope.organizationId })
      .returning();
    return created;
  }

  async updateJourney(
    scope: OrgScope,
    journeyId: number,
    values: Partial<typeof journeys.$inferInsert>,
  ): Promise<typeof journeys.$inferSelect | null> {
    const [updated] = await this.db
      .update(journeys)
      .set({ ...values, updatedAt: new Date().toISOString() })
      .where(
        and(eq(journeys.id, journeyId), eq(journeys.organizationId, scope.organizationId)),
      )
      .returning();
    return updated ?? null;
  }

  /** Cascades `journey_courses` and `journey_enrollments` via FK (spec §3.1, §3.3). */
  async deleteJourney(scope: OrgScope, journeyId: number): Promise<void> {
    await this.db
      .delete(journeys)
      .where(
        and(eq(journeys.id, journeyId), eq(journeys.organizationId, scope.organizationId)),
      );
  }

  /** Course ids that resolve inside this scope (content — org or platform). See `idList`. */
  async filterCoursesInScope(scope: OrgScope, courseIds: number[]): Promise<number[]> {
    if (courseIds.length === 0) return [];
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT id FROM courses WHERE id IN ${idList(courseIds)} AND ${contentScope('courses', scope)}
    `);
    return rows.map((r) => Number(r.id));
  }

  /**
   * Which of these courses cannot be a STEP, and why.
   *
   * A session's companion training (§10.7) and an approved external
   * certification (§10.26) are real courses with real hours, and neither can
   * be delivered by putting it in a path. Both are already absent from the
   * admin Course Library the picker reads, so the UI never offers one — but
   * the API accepted them, which is the same screen-that-lies gap read from
   * the other side, and a path in the live database has one.
   */
  async undeliverableCourses(
    scope: OrgScope,
    courseIds: number[],
  ): Promise<{ id: number; name: string; reason: string }[]> {
    if (courseIds.length === 0) return [];
    return this.db.all<{ id: number; name: string; reason: string }>(sql`
      SELECT id, name,
             CASE WHEN session_id IS NOT NULL
                  THEN 'it is a live session, which learners join through its roster'
                  WHEN xapi_completion_id IS NOT NULL
                  THEN 'it is a course completed outside Spectra LMS'
                  ELSE 'it is an externally completed certification' END AS reason
      FROM courses
      WHERE id IN ${idList(courseIds)}
        AND ${contentScope('courses', scope)}
        AND (session_id IS NOT NULL OR external_certification_id IS NOT NULL OR xapi_completion_id IS NOT NULL)
      ORDER BY name
    `);
  }

  /**
   * Replaces the journey's whole course list in one transaction: delete then
   * bulk insert, rather than diffing — the admin form always resends the
   * complete ordered list, so a diff would just be a slower way to reach the
   * same rows.
   */
  async replaceCourses(
    scope: OrgScope,
    journeyId: number,
    items: { courseId: number; sortOrder: number; isRequired: boolean }[],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.delete(journeyCourses).where(eq(journeyCourses.journeyId, journeyId));
      if (items.length === 0) return;
      await tx.insert(journeyCourses).values(
        items.map((item) => ({
          organizationId: scope.organizationId,
          journeyId,
          courseId: item.courseId,
          sortOrder: item.sortOrder,
          isRequired: item.isRequired ? 1 : 0,
        })),
      );
    });
  }

  /* ── Learner-facing reads ── */

  /** One row per journey the learner is enrolled on; `assertCourseUnlocked` still checks per-course. */
  async findEnrollment(scope: OrgScope, userId: number, journeyId: number) {
    const rows = await this.db
      .select({
        id: journeyEnrollments.id,
        completedAt: journeyEnrollments.completedAt,
        // The learner's own dates, which the detail view reports beside the
        // path's. Drizzle `.select()` so these are camelCase (§10.10).
        assignedAt: journeyEnrollments.assignedAt,
        dueDate: journeyEnrollments.dueDate,
      })
      .from(journeyEnrollments)
      .where(
        and(
          eq(journeyEnrollments.userId, userId),
          eq(journeyEnrollments.journeyId, journeyId),
          eq(journeyEnrollments.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Minutes of a course still to do for one learner: the declared minutes of
   * its active lessons not completed, less what a part-watched video already
   * covers (capped at the lesson's minutes). The same rule as the learner's
   * course rows (`remainingMinutes`), so a path step and its course agree.
   */
  private minutesLeftExpr(courseId: SQL, userId: SQL): SQL {
    return sql`(SELECT COALESCE(SUM(GREATEST(0,
                 COALESCE(l.duration_minutes, 0)
                 - LEAST(COALESCE(vp.watched_seconds, 0) / 60.0, COALESCE(l.duration_minutes, 0)))), 0)
               FROM lessons l
               JOIN course_modules cm ON cm.id = l.module_id
               LEFT JOIN lesson_video_progress vp ON vp.lesson_id = l.id AND vp.user_id = ${userId}
              WHERE cm.course_id = ${courseId} AND l.is_active = 1 AND cm.is_active = 1
                AND NOT EXISTS (SELECT 1 FROM user_lesson_completions ulc
                                 WHERE ulc.lesson_id = l.id AND ulc.user_id = ${userId}))`;
  }

  /** Active assessments on a course. */
  private assessmentCountExpr(courseId: SQL): SQL {
    return sql`(SELECT COUNT(*) FROM assessments a WHERE a.course_id = ${courseId} AND a.is_active = 1)`;
  }

  /**
   * Every enrolled journey's progress, in ONE query with correlated
   * subqueries — the template is `CertificatesRepository.getCompletionSnapshot`
   * (spec §7.2): a query per journey here would be the same 24-round-trip
   * defect it fixed.
   */
  async listForLearner(
    scope: OrgScope,
    userId: number,
    pagination: { limit: number; offset: number },
  ) {
    const totalRequired = sql`(SELECT COUNT(*) FROM journey_courses jc
      WHERE jc.journey_id = j.id AND jc.is_required = 1)`;
    const completedRequired = sql`(SELECT COUNT(*) FROM journey_courses jc
      WHERE jc.journey_id = j.id AND jc.is_required = 1
        AND ${this.courseCompleteExpr(sql`jc.course_id`, sql`je.user_id`)})`;
    const nextCourseName = sql`(SELECT c2.name FROM journey_courses jc2
      JOIN courses c2 ON c2.id = jc2.course_id
      WHERE jc2.journey_id = j.id AND jc2.is_required = 1
        AND NOT ${this.courseCompleteExpr(sql`jc2.course_id`, sql`je.user_id`)}
      ORDER BY jc2.sort_order ASC LIMIT 1)`;

    // The list card reports three counts and a total length. They are
    // computed HERE rather than per card, because a learner with six paths
    // would otherwise cost 24 extra round trips to draw one page (§7.1).
    //
    // Note these count EVERY course in the path, not only the required ones
    // that `total_required` above measures progress against. A card saying
    // "5 courses" and then listing six chips would be the two-numbers
    // failure; progress is a separate question and keeps its own predicate.
    const courseCount = sql`(SELECT COUNT(*) FROM journey_courses jc
      WHERE jc.journey_id = j.id)`;
    const completedCount = sql`(SELECT COUNT(*) FROM journey_courses jc
      WHERE jc.journey_id = j.id
        AND ${this.courseCompleteExpr(sql`jc.course_id`, sql`je.user_id`)})`;
    // Started but not finished: at least one lesson done, and not complete.
    const inProgressCount = sql`(SELECT COUNT(*) FROM journey_courses jc
      WHERE jc.journey_id = j.id
        AND NOT ${this.courseCompleteExpr(sql`jc.course_id`, sql`je.user_id`)}
        AND EXISTS (
          SELECT 1 FROM user_lesson_completions ulc
          JOIN lessons l ON l.id = ulc.lesson_id
          JOIN course_modules cm ON cm.id = l.module_id
          WHERE cm.course_id = jc.course_id AND ulc.user_id = je.user_id
            AND l.is_active = 1 AND cm.is_active = 1
        ))`;
    const totalMinutes = sql`(SELECT COALESCE(SUM(l.duration_minutes), 0)
      FROM journey_courses jc
      JOIN course_modules cm ON cm.course_id = jc.course_id AND cm.is_active = 1
      JOIN lessons l ON l.module_id = cm.id AND l.is_active = 1
      WHERE jc.journey_id = j.id)`;

    return this.db.all<{
      enrollment_id: number;
      journey_id: number;
      title: string;
      description: string | null;
      tag: string | null;
      skills: string | null;
      thumbnail_url: string | null;
      badge_label: string;
      badge_icon: string;
      points_bonus: number;
      assigned_at: string;
      due_date: string | null;
      completed_at: string | null;
      total_required: number;
      completed_required: number;
      next_course_name: string | null;
      course_count: number;
      completed_count: number;
      in_progress_count: number;
      total_minutes: number;
    }>(sql`
      SELECT je.id AS enrollment_id, j.id AS journey_id, j.title, j.description,
             j.tag, j.skills, j.thumbnail_url, j.badge_label, j.badge_icon,
             j.points_bonus, je.assigned_at, je.due_date, je.completed_at,
             (${totalRequired}) AS total_required,
             (${completedRequired}) AS completed_required,
             (${nextCourseName}) AS next_course_name,
             (${courseCount}) AS course_count,
             (${completedCount}) AS completed_count,
             (${inProgressCount}) AS in_progress_count,
             (${totalMinutes}) AS total_minutes
      FROM journey_enrollments je
      JOIN journeys j ON j.id = je.journey_id
      WHERE je.user_id = ${userId} AND ${orgScope('je', scope)}
      ORDER BY je.assigned_at DESC
      LIMIT ${pagination.limit} OFFSET ${pagination.offset}
    `);
  }

  /**
   * Every course in a journey, in sequence, with the completion flag the
   * gating rule and the detail view both read. ONE query per journey — never
   * per course (spec §4.3, §7.2).
   */
  async getJourneySteps(
    scope: OrgScope,
    journeyId: number,
    userId: number,
  ): Promise<JourneyStep[]> {
    const rows = await this.db.all<{
      journey_course_id: number;
      course_id: number;
      course_name: string;
      thumbnail_url: string | null;
      sort_order: number;
      is_required: number;
      is_complete: boolean;
      source_journey_id: number | null;
      has_assignment: boolean;
      duration_minutes: number;
      lessons_total: number;
      lessons_done: number;
      best_score: number | null;
      has_passed: number | null;
      due_date: string | null;
      content_types: string | null;
      course_tags: string | null;
      minutes_left: number;
      assessment_count: number;
    }>(sql`
      SELECT jc.id AS journey_course_id, jc.course_id, c.name AS course_name,
             c.thumbnail_url, jc.sort_order, jc.is_required,
             ${this.courseCompleteExpr(sql`jc.course_id`, sql`${userId}::int`)} AS is_complete,
             uca.source_journey_id, (uca.id IS NOT NULL) AS has_assignment,
             -- What a STEP CARD has to say beyond complete/not: how long it
             -- is, how far in they are, and how they did. Correlated
             -- subqueries in the one statement rather than a query per step
             -- (§7.1) — a twelve-course path would otherwise cost 48 round
             -- trips to draw one screen.
             (SELECT COALESCE(SUM(l.duration_minutes), 0) FROM lessons l
               JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = jc.course_id AND l.is_active = 1
                 AND cm.is_active = 1) AS duration_minutes,
             (SELECT COUNT(*) FROM lessons l
               JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = jc.course_id AND l.is_active = 1
                 AND cm.is_active = 1) AS lessons_total,
             (SELECT COUNT(*) FROM user_lesson_completions ulc
               JOIN lessons l ON l.id = ulc.lesson_id
               JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = jc.course_id AND ulc.user_id = ${userId}
                 AND l.is_active = 1 AND cm.is_active = 1) AS lessons_done,
             (SELECT MAX(t.percentage) FROM user_assessment_attempts t
               JOIN assessments a ON a.id = t.assessment_id
               WHERE a.course_id = jc.course_id AND t.user_id = ${userId}) AS best_score,
             (SELECT MAX(t.is_passed) FROM user_assessment_attempts t
               JOIN assessments a ON a.id = t.assessment_id
               WHERE a.course_id = jc.course_id AND t.user_id = ${userId}) AS has_passed,
             -- What the step is MADE OF, so the card can show a content-type
             -- icon. A course has no content_type of its own — that column
             -- is on lessons — so this is the same string_agg the learner
             -- course cards use (learner.repository courseContentTypes),
             -- and the SERVICE reduces it to one dominant type. One course
             -- holding video and a PDF is a video course with a reading, not
             -- two courses.
             (SELECT string_agg(DISTINCT l.content_type, ',') FROM lessons l
               JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = jc.course_id AND l.is_active = 1
                 AND cm.is_active = 1) AS content_types,
             c.tags AS course_tags,
             ${this.minutesLeftExpr(sql`jc.course_id`, sql`${userId}::int`)} AS minutes_left,
             ${this.assessmentCountExpr(sql`jc.course_id`)} AS assessment_count,
             uca.due_date
      FROM journey_courses jc
      JOIN journeys j ON j.id = jc.journey_id
      JOIN courses c ON c.id = jc.course_id
      LEFT JOIN user_course_assignments uca
        ON uca.course_id = jc.course_id AND uca.user_id = ${userId}
        AND uca.organization_id = ${scope.organizationId}
      WHERE jc.journey_id = ${journeyId} AND ${contentScope('j', scope)}
      ORDER BY jc.sort_order ASC, jc.id ASC
    `);

    return rows.map((row) => ({
      journeyCourseId: Number(row.journey_course_id),
      courseId: Number(row.course_id),
      courseName: row.course_name,
      thumbnailUrl: row.thumbnail_url,
      sortOrder: Number(row.sort_order),
      isRequired: Number(row.is_required) === 1,
      isComplete: Boolean(row.is_complete),
      sourceJourneyId: row.source_journey_id === null ? null : Number(row.source_journey_id),
      hasAssignment: Boolean(row.has_assignment),
      durationMinutes: Number(row.duration_minutes ?? 0),
      lessonsTotal: Number(row.lessons_total ?? 0),
      lessonsDone: Number(row.lessons_done ?? 0),
      bestScore: row.best_score === null ? null : Number(row.best_score),
      hasPassed: row.has_passed === null ? null : Number(row.has_passed) === 1,
      dueDate: row.due_date ?? null,
      contentTypes: row.content_types ?? null,
      courseTags: row.course_tags ?? null,
      minutesLeft: Math.ceil(Number(row.minutes_left ?? 0) - 1e-9),
      assessmentCount: Number(row.assessment_count ?? 0),
    }));
  }

  /**
   * The ordered course list for SEVERAL paths at once, compact.
   *
   * What the list card's chip sequence needs — the order, the name, and
   * enough to colour each chip — for every path on the page in ONE query.
   * `getJourneySteps` answers the same question in far more detail for one
   * path; calling it per card would be six round trips to draw six cards,
   * which is the N+1 §7.1 exists to forbid.
   *
   * Returns nothing for an empty id list rather than emitting `IN ()`, which
   * Postgres rejects.
   */
  async compactStepsForJourneys(
    scope: OrgScope,
    userId: number,
    journeyIds: number[],
  ) {
    if (journeyIds.length === 0) return [];
    return this.db.all<{
      journey_id: number;
      course_id: number;
      course_name: string;
      sort_order: number;
      is_required: number;
      is_complete: boolean;
      lessons_done: number;
      has_passed: number | null;
      content_types: string | null;
      course_tags: string | null;
      lessons_total: number;
      duration_minutes: number;
      minutes_left: number;
      assessment_count: number;
    }>(sql`
      SELECT jc.journey_id, jc.course_id, c.name AS course_name,
             jc.sort_order, jc.is_required,
             ${this.courseCompleteExpr(sql`jc.course_id`, sql`${userId}::int`)} AS is_complete,
             (SELECT COUNT(*) FROM user_lesson_completions ulc
               JOIN lessons l ON l.id = ulc.lesson_id
               JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = jc.course_id AND ulc.user_id = ${userId}
                 AND l.is_active = 1 AND cm.is_active = 1) AS lessons_done,
             (SELECT MAX(t.is_passed) FROM user_assessment_attempts t
               JOIN assessments a ON a.id = t.assessment_id
                WHERE a.course_id = jc.course_id AND t.user_id = ${userId}) AS has_passed,
              -- Same two columns getJourneySteps reads, for the same two
              -- reasons: the chip's content-type icon, and the tags of the
              -- COMPLETED steps, which are the skills the learner has
              -- actually earned on this path. Still one statement for every
              -- card on the page (§7.1) — these are correlated subqueries,
              -- not a second round trip per chip.
              (SELECT string_agg(DISTINCT l.content_type, ',') FROM lessons l
                JOIN course_modules cm ON cm.id = l.module_id
                WHERE cm.course_id = jc.course_id AND l.is_active = 1
                  AND cm.is_active = 1) AS content_types,
              c.tags AS course_tags,
              (SELECT COUNT(*) FROM lessons l
                JOIN course_modules cm ON cm.id = l.module_id
                WHERE cm.course_id = jc.course_id AND l.is_active = 1
                  AND cm.is_active = 1) AS lessons_total,
              (SELECT COALESCE(SUM(l.duration_minutes), 0) FROM lessons l
                JOIN course_modules cm ON cm.id = l.module_id
                WHERE cm.course_id = jc.course_id AND l.is_active = 1
                  AND cm.is_active = 1) AS duration_minutes,
              ${this.minutesLeftExpr(sql`jc.course_id`, sql`${userId}::int`)} AS minutes_left,
              ${this.assessmentCountExpr(sql`jc.course_id`)} AS assessment_count
      FROM journey_courses jc
      JOIN journeys j ON j.id = jc.journey_id
      JOIN courses c ON c.id = jc.course_id
      WHERE jc.journey_id IN (${sql.join(journeyIds.map((id) => sql`${id}`), sql`, `)})
        AND ${contentScope('j', scope)}
      ORDER BY jc.journey_id ASC, jc.sort_order ASC, jc.id ASC
    `);
  }

  /** The gating source for one learner's one course assignment — §4.3. */
  async findAssignmentSource(scope: OrgScope, userId: number, courseId: number) {
    const rows = await this.db.all<{ source_journey_id: number | null }>(sql`
      SELECT source_journey_id FROM user_course_assignments
      WHERE user_id = ${userId} AND course_id = ${courseId}
        AND organization_id = ${scope.organizationId}
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /* ── Admin: per-journey learners ── */

  async listLearners(
    scope: OrgScope,
    journeyId: number,
    pagination: { limit: number; offset: number },
  ) {
    const totalRequired = sql`(SELECT COUNT(*) FROM journey_courses jc
      WHERE jc.journey_id = je.journey_id AND jc.is_required = 1)`;
    const completedRequired = sql`(SELECT COUNT(*) FROM journey_courses jc
      WHERE jc.journey_id = je.journey_id AND jc.is_required = 1
        AND ${this.courseCompleteExpr(sql`jc.course_id`, sql`je.user_id`)})`;
    const nextCourseName = sql`(SELECT c2.name FROM journey_courses jc2
      JOIN courses c2 ON c2.id = jc2.course_id
      WHERE jc2.journey_id = je.journey_id AND jc2.is_required = 1
        AND NOT ${this.courseCompleteExpr(sql`jc2.course_id`, sql`je.user_id`)}
      ORDER BY jc2.sort_order ASC LIMIT 1)`;

    return this.db.all<{
      enrollment_id: number;
      user_id: number;
      first_name: string;
      last_name: string;
      email: string;
      assigned_at: string;
      due_date: string | null;
      completed_at: string | null;
      total_required: number;
      completed_required: number;
      next_course_name: string | null;
    }>(sql`
      SELECT je.id AS enrollment_id, u.id AS user_id, u.first_name, u.last_name, u.email,
             je.assigned_at, je.due_date, je.completed_at,
             (${totalRequired}) AS total_required,
             (${completedRequired}) AS completed_required,
             (${nextCourseName}) AS next_course_name
      FROM journey_enrollments je
      JOIN users u ON u.id = je.user_id
      WHERE je.journey_id = ${journeyId} AND ${orgScope('je', scope)}
      ORDER BY u.first_name, u.last_name
      LIMIT ${pagination.limit} OFFSET ${pagination.offset}
    `);
  }

  async countLearners(scope: OrgScope, journeyId: number): Promise<number> {
    const rows = await this.db.all<{ total: number }>(sql`
      SELECT COUNT(*)::int AS total FROM journey_enrollments je
      WHERE je.journey_id = ${journeyId} AND ${orgScope('je', scope)}
    `);
    return rows[0]?.total ?? 0;
  }

  /* ── Assignment (spec §4.1 acceptance 3, 4) ── */

  /** Narrows caller-supplied ids to real, active learners in this org. See `idList`. */
  async filterLearnersInOrg(scope: OrgScope, userIds: number[]): Promise<number[]> {
    if (userIds.length === 0) return [];
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT id FROM users
      WHERE id IN ${idList(userIds)} AND role = 'learner' AND is_active = 1
        AND ${orgScope('users', scope)}
    `);
    return rows.map((r) => Number(r.id));
  }

  async countActiveLearnersInDepartment(scope: OrgScope, department: string): Promise<number> {
    const rows = await this.db.all<{ total: number }>(sql`
      SELECT COUNT(*)::int AS total FROM users u
      WHERE u.role = 'learner' AND u.is_active = 1 AND u.department = ${department}
        AND ${orgScope('u', scope)}
    `);
    return rows[0]?.total ?? 0;
  }

  private matchCondition(match: LearnerMatch, scope: OrgScope): SQL {
    const base = sql`u.role = 'learner' AND u.is_active = 1 AND ${orgScope('u', scope)}`;
    // Callers only reach here with a non-empty `userIds` (spec §4.1's
    // assign() returns early at `targetCount === 0`), so `idList` never sees
    // an empty list (see `idList` on why not a bare array or `ANY`).
    return match.kind === 'ids'
      ? sql`${base} AND u.id IN ${idList(match.userIds)}`
      : sql`${base} AND u.department = ${match.department}`;
  }

  /**
   * Assigns a path: the enrolment rows and every member course, in ONE
   * transaction, inside course availability (0112).
   *
   * A member course with an enrolment window or a seat limit is checked first,
   * for the learners who would be NEW on it (a learner who already holds the
   * course needs nothing). Seat-limited courses are locked in id order with
   * the same advisory lock every other enrolment path takes, so the count and
   * the insert cannot race. All or nothing: the first refusal, in path order,
   * is returned and nothing is written — a path with a closed or full course
   * cannot be half-assigned. An admin assigning a path is the approval for
   * any approval-required course in it; such learners' pending requests are
   * settled as approved.
   *
   * Returns the newly enrolled learner ids.
   */
  async assignWithinAvailability(
    scope: OrgScope,
    journeyId: number,
    match: LearnerMatch,
    adminId: number,
    dueDate: string | null,
    today: string,
  ): Promise<{ enrolled: number[]; refusal: AvailabilityRefusal | null }> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(${SEAT_LOCK_NAMESPACE}::int, c.id)
          FROM (SELECT DISTINCT c.id FROM journey_courses jc
                  JOIN courses c ON c.id = jc.course_id
                 WHERE jc.journey_id = ${journeyId} AND c.seat_limit IS NOT NULL
                 ORDER BY c.id) c
      `);
      const constrained = (
        await tx.execute(sql`
          SELECT c.id, c.name, c.available_from, c.available_until, c.seat_limit,
                 (SELECT COUNT(*)::int FROM user_course_assignments a
                   WHERE a.course_id = c.id AND a.organization_id = ${scope.organizationId}) AS taken,
                 (SELECT COUNT(*)::int FROM users u
                   WHERE ${this.matchCondition(match, scope)}
                     AND NOT EXISTS (SELECT 1 FROM user_course_assignments a2
                                      WHERE a2.user_id = u.id AND a2.course_id = c.id)) AS adding
            FROM journey_courses jc
            JOIN courses c ON c.id = jc.course_id
           WHERE jc.journey_id = ${journeyId}
             AND (c.available_from IS NOT NULL OR c.available_until IS NOT NULL OR c.seat_limit IS NOT NULL)
           ORDER BY jc.sort_order, c.id
        `)
      ).rows as Array<{
        id: number;
        name: string;
        available_from: string | null;
        available_until: string | null;
        seat_limit: number | null;
        taken: number;
        adding: number;
      }>;
      for (const c of constrained) {
        const adding = Number(c.adding);
        if (adding <= 0) continue;
        const course = {
          name: c.name,
          availableFrom: c.available_from,
          availableUntil: c.available_until,
          seatLimit: c.seat_limit === null ? null : Number(c.seat_limit),
        };
        const refusal = windowRefusal(course, today) ?? seatRefusal(course, Number(c.taken), adding);
        if (refusal) return { enrolled: [], refusal };
      }

      const enrolled = await this.enrollLearners(tx, scope, journeyId, match, adminId, dueDate);
      await this.assignJourneyCourses(tx, scope, journeyId, match, adminId, dueDate);
      await tx.execute(sql`
        UPDATE course_enrolment_requests r
           SET status = 'approved', decided_at = now(), decided_by = ${adminId}
         WHERE r.status = 'pending'
           AND r.organization_id = ${scope.organizationId}
           AND r.course_id IN (SELECT course_id FROM journey_courses WHERE journey_id = ${journeyId})
           AND r.user_id IN (SELECT u.id FROM users u WHERE ${this.matchCondition(match, scope)})
      `);
      return { enrolled, refusal: null };
    });
  }

  /**
   * Enrolls every matching learner in ONE statement (spec §4.1 acceptance 3 —
   * no `await` inside a loop, the same shape as
   * `SessionsRepository.enrollDepartment`). Already-enrolled learners are
   * skipped by `UNIQUE(user_id, journey_id)` rather than filtered first.
   * Returns how many rows were newly created.
   */
  private async enrollLearners(
    tx: Tx,
    scope: OrgScope,
    journeyId: number,
    match: LearnerMatch,
    adminId: number,
    dueDate: string | null,
  ): Promise<number[]> {
    // RETURNING past ON CONFLICT DO NOTHING: the insert itself reports who
    // was NEWLY enrolled, so re-assigning a department notifies only the
    // people it actually added (the same shape as SessionsService.addToRoster).
    const result = await tx.execute(sql`
      INSERT INTO journey_enrollments (organization_id, journey_id, user_id, assigned_by, due_date)
      SELECT u.organization_id, ${journeyId}, u.id, ${adminId}, ${dueDate}
      FROM users u
      WHERE ${this.matchCondition(match, scope)}
      ON CONFLICT (user_id, journey_id) DO NOTHING
      RETURNING user_id
    `);
    return (result.rows as Array<{ user_id: number }>).map((r) => Number(r.user_id));
  }

  /** How many courses a path holds — the one figure its assignment email states. */
  async countCourses(journeyId: number): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM journey_courses WHERE journey_id = ${journeyId}
    `);
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Assigns every member course to every matching learner in ONE statement.
   * `source_journey_id` is set on the new row; `ON CONFLICT DO NOTHING` means
   * a pre-existing direct assignment (source_journey_id NULL) is left
   * completely untouched — spec §3.5, §4.3, acceptance 4.
   */
  private async assignJourneyCourses(
    tx: Tx,
    scope: OrgScope,
    journeyId: number,
    match: LearnerMatch,
    adminId: number,
    dueDate: string | null,
  ): Promise<void> {
    await tx.execute(sql`
      INSERT INTO user_course_assignments
        (organization_id, user_id, course_id, assigned_by, due_date, source_journey_id)
      SELECT u.organization_id, u.id, jc.course_id, ${adminId}, ${dueDate}, ${journeyId}
      FROM users u
      CROSS JOIN journey_courses jc
      WHERE ${this.matchCondition(match, scope)} AND jc.journey_id = ${journeyId}
      ON CONFLICT (user_id, course_id) DO NOTHING
    `);
  }

  async removeEnrollment(scope: OrgScope, journeyId: number, userId: number): Promise<void> {
    await this.db
      .delete(journeyEnrollments)
      .where(
        and(
          eq(journeyEnrollments.journeyId, journeyId),
          eq(journeyEnrollments.userId, userId),
          eq(journeyEnrollments.organizationId, scope.organizationId),
        ),
      );
  }

  /**
   * Withdraws only the course assignments THIS journey created
   * (`source_journey_id = journeyId`) — a pre-existing direct assignment
   * (NULL) is left alone, mirroring `SessionsRepository`'s roster removal.
   */
  async withdrawJourneyCourseAssignments(
    scope: OrgScope,
    journeyId: number,
    userId: number,
  ): Promise<void> {
    await this.db.run(sql`
      DELETE FROM user_course_assignments
      WHERE user_id = ${userId} AND source_journey_id = ${journeyId}
        AND organization_id = ${scope.organizationId}
    `);
  }

  /* ── Completion (spec §4.2) ── */

  /** Journeys this course belongs to, that this learner is on and has not finished. ONE query. */
  /**
   * Completed enrolments are included ON PURPOSE. The path rewards (certificate,
   * path badge) are idempotent and re-run on every trigger so a failed payout
   * heals on the learner's next lesson (journeys.service onCourseProgress).
   * Filtering `completed_at IS NULL` here made that unreachable: on 2026-12-03
   * a path certificate failed once in production (course_id was still NOT NULL)
   * and could never be issued afterwards.
   */
  async findEnrolledJourneysContainingCourse(
    scope: OrgScope,
    userId: number,
    courseId: number,
  ): Promise<number[]> {
    const rows = await this.db.all<{ journey_id: number }>(sql`
      SELECT je.journey_id FROM journey_enrollments je
      JOIN journey_courses jc ON jc.journey_id = je.journey_id AND jc.course_id = ${courseId}
      WHERE je.user_id = ${userId}
        AND ${orgScope('je', scope)}
    `);
    return rows.map((r) => Number(r.journey_id));
  }

  /**
   * Idempotent on purpose (spec acceptance 12): only stamps rows still open,
   * so replaying the trigger is a no-op the second time.
   */
  async markCompleted(scope: OrgScope, journeyId: number, userId: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE journey_enrollments SET completed_at = now()
      WHERE journey_id = ${journeyId} AND user_id = ${userId}
        AND completed_at IS NULL AND ${orgScope('journey_enrollments', scope)}
      RETURNING id
    `);
    return rows.length > 0;
  }
}
