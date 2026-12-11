import { Injectable } from '@nestjs/common';
import { type SQL, and, asc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';

import { type AvailabilityRefusal, SEAT_LOCK_NAMESPACE, seatRefusal } from '@/common/course-availability';
import { type Database, DatabaseService } from '@/database/database.service';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';
import { courseCompleteSql } from '@/modules/journeys/course-complete.sql';
import {
  assessmentOptions,
  assessmentQuestions,
  assessments,
  courseModules,
  courseResources,
  courses,
  scormPackages,
  lessons,
  userCourseAssignments,
  lessonResources,
} from '@/database/schema';
import { remapRuleAssessments, storedCompletionRule } from '@/common/completion-rule';

/** A Drizzle transaction handle. */
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];


/**
 * An `IN (...)` list of integer ids.
 *
 * NOT `= ANY(${ids})`: Drizzle's `sql` template does not bind a JS array as a
 * single Postgres array parameter — it expands it into comma-separated bound
 * params, which is `IN`'s shape and not `ANY`'s. The result parsed as a record
 * and the query failed at runtime with `operator does not exist: integer =
 * record`, so every caller 500'd. Same idiom as `JourneysRepository.idList`.
 */
function idList(ids: number[]): SQL {
  return sql`(${sql.join(ids.map((id) => sql`${id}::int`), sql`, `)})`;
}

@Injectable()
export class CoursesRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * `scope` is first on every method here (and across the sibling modules): it
   * is required, security-relevant, reads like a context argument, and can
   * never collide with an optional or defaulted parameter that follows it.
   */

  /* ── Courses ── */

  /**
   * Content library listing.
   *
   * `completion_pct` used to be a follow-up query per course inside a loop.
   * It is now a correlated subquery: for each course, count the assignments
   * whose completed-lesson count reaches the course's active lesson count.
   *
   * `c` is the query root — every subquery below is anchored on `c.id`, so it
   * inherits tenancy from the outer WHERE and needs no predicate of its own.
   */
  /**
   * The Course Library list.
   *
   * `archived` swaps between the active library and the archive — they are
   * never mixed. An archived course showing up in the assign-learning picker
   * is precisely what archiving exists to prevent, so the predicate is in the
   * query rather than left to the caller to remember.
   */
  async listWithStats(scope: OrgScope, archived = false) {
    return this.db.all(sql`
      SELECT c.*,
        (SELECT COUNT(*) FROM course_modules
         WHERE course_id = c.id AND is_active = 1) AS modules_count,
        (SELECT COUNT(*) FROM lessons l
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = c.id AND l.is_active = 1) AS lessons_count,
        (SELECT COUNT(*) FROM assessments
         WHERE course_id = c.id AND is_active = 1) AS assessments_count,
        -- ORG-SCOPED, unlike the content counts above it. A platform-owned
        -- course is readable by every tenant (contentScope) but its
        -- assignments are ACTIVITY and belong to one org each. Unscoped, this
        -- org's admin saw 13 enrolments on a global course of which 2 were
        -- another tenant's — a cross-tenant count, and a number that
        -- disagreed with the roster popup, which was scoped correctly.
        (SELECT COUNT(*) FROM user_course_assignments uca0
         WHERE uca0.course_id = c.id AND ${orgScope('uca0', scope)}) AS enrollments_count,
        -- Pending enrolment requests (0112), activity, so org-scoped too.
        (SELECT COUNT(*)::int FROM course_enrolment_requests cer
         WHERE cer.course_id = c.id AND cer.status = 'pending'
           AND ${orgScope('cer', scope)}) AS pending_requests_count,
        (SELECT COALESCE(SUM(l.duration_minutes), 0) FROM lessons l
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = c.id AND l.is_active = 1
           AND cm.is_active = 1) AS total_duration_minutes,
        (SELECT MIN(a.passing_score) FROM assessments a
         WHERE a.course_id = c.id AND a.is_active = 1) AS passing_score,
        (SELECT a.title FROM assessments a
         WHERE a.course_id = c.id AND a.is_active = 1
         ORDER BY a.created_at LIMIT 1) AS first_assessment_title,
        -- Same rule: an attempt is activity, so another tenant's scores must
        -- not move this org's average on a shared course.
        (SELECT COALESCE(ROUND(AVG(uaa.percentage)), 0)
         FROM user_assessment_attempts uaa
         JOIN assessments a ON a.id = uaa.assessment_id
         WHERE a.course_id = c.id AND ${orgScope('uaa', scope)}) AS avg_score,
        -- Completed by the ONE definition (course-complete.sql.ts): a recorded
        -- completion (certificate on or off, any completion rule) or the
        -- default rule met.
        (SELECT COUNT(*) FROM user_course_assignments uca
         WHERE uca.course_id = c.id
           AND ${orgScope('uca', scope)}
           AND ${courseCompleteSql(sql`uca.course_id`, sql`uca.user_id`)}
        ) AS completed_enrollments,
        -- Started but not completed. Counted rather than estimated: the
        -- reference mock derives "in progress" as 65% of the remainder, which
        -- is a made-up number sitting next to two real ones on the same bar.
        (SELECT COUNT(*) FROM user_course_assignments uca
          WHERE uca.course_id = c.id
            AND ${orgScope('uca', scope)}
            AND EXISTS (SELECT 1 FROM user_lesson_completions ulc
                  JOIN lessons l5 ON l5.id = ulc.lesson_id
                  JOIN course_modules cm5 ON cm5.id = l5.module_id
                 WHERE cm5.course_id = c.id AND ulc.user_id = uca.user_id
                   AND l5.is_active = 1 AND cm5.is_active = 1)
            AND NOT ${courseCompleteSql(sql`uca.course_id`, sql`uca.user_id`)}
        ) AS in_progress_enrollments
      FROM courses c
      WHERE ${contentScope('c', scope)}
        AND c.archived_at IS ${archived ? sql`NOT NULL` : sql`NULL`}
        -- E-LEARNING ONLY. A session's companion training course (§10.7) is
        -- an implementation detail of Live Sessions, not a library entry: it
        -- is created and renamed by the session, the course editor refuses to
        -- touch it, and it cannot be published, assigned or archived on its
        -- own. Listing it here offered an admin a row where almost every
        -- control was refused. Sessions & Attendance is where they live.
        AND c.session_id IS NULL
         AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL
      ORDER BY c.created_at DESC
    `);
  }

  /** How many of this org's courses are archived — for the toggle's badge. */
  async archivedCount(scope: OrgScope): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM courses c
      WHERE ${contentScope('c', scope)} AND c.archived_at IS NOT NULL
        -- Same predicate as the list above, or the badge promises rows the
        -- toggle will not show.
        AND c.session_id IS NULL
         AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL
    `);
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Archive or restore, in one statement for any number of ids.
   *
   * `is_active` is untouched on purpose: archive is orthogonal to
   * published/draft, so a course restored from the archive comes back exactly
   * as published or draft as it went in, rather than to a default somebody
   * chose for it.
   */
  async setArchived(
    scope: OrgScope,
    ids: number[],
    archived: boolean,
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE courses c
         SET archived_at = ${archived ? sql`now()` : sql`NULL`},
             updated_at = now()
       WHERE c.id IN ${idList(ids)}
         AND c.organization_id = ${scope.organizationId}
         AND c.session_id IS NULL
         AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL
      RETURNING c.id
    `);
    return rows.length;
  }

  /**
   * Bulk publish / unpublish.
   *
   * Scoped to `organization_id`, NOT `contentScope`: a platform-owned course
   * is readable by every tenant and must not be publishable by any of them.
   * `session_id IS NULL` keeps session trainings out, the same refusal
   * `CoursesService.assertNotSessionTraining` makes one at a time (§10.7).
   */
  async setPublished(
    scope: OrgScope,
    ids: number[],
    published: boolean,
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE courses c
         SET is_active = ${published ? 1 : 0}, updated_at = now()
       WHERE c.id IN ${idList(ids)}
         AND c.organization_id = ${scope.organizationId}
         AND c.session_id IS NULL
         AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL
         AND c.archived_at IS NULL
      RETURNING c.id
    `);
    return rows.length;
  }

  /* ── Lesson resources ───────────────────────────────────────────────────
     Supporting material on a lesson. Reference only — no duration, no bearing
     on completion or learning hours (§10.4).
  ────────────────────────────────────────────────────────────────────────── */

  async listResources(scope: OrgScope, lessonId: number) {
    return this.db
      .select({
        id: lessonResources.id,
        lesson_id: lessonResources.lessonId,
        title: lessonResources.title,
        resource_type: lessonResources.resourceType,
        source: lessonResources.source,
        file_name: lessonResources.fileName,
        file_size_bytes: lessonResources.fileSizeBytes,
        mime_type: lessonResources.mimeType,
        url: lessonResources.url,
        sort_order: lessonResources.sortOrder,
        created_at: lessonResources.createdAt,
      })
      .from(lessonResources)
      .where(
        and(
          eq(lessonResources.lessonId, lessonId),
          eq(lessonResources.organizationId, scope.organizationId),
        ),
      )
      .orderBy(asc(lessonResources.sortOrder), asc(lessonResources.id));
  }

  /**
   * Resources for MANY lessons in one query, so the admin lesson list does not
   * fan out into a query per row (§7.1).
   */
  async listResourcesForLessons(scope: OrgScope, lessonIds: number[]) {
    if (lessonIds.length === 0) return [];
    return this.db.all<{
      id: number;
      lesson_id: number;
      title: string;
      resource_type: string;
      source: string;
      file_name: string | null;
      file_size_bytes: number | null;
      mime_type: string | null;
      url: string | null;
      sort_order: number;
    }>(sql`
      SELECT id, lesson_id, title, resource_type, source,
             file_name, file_size_bytes, mime_type, url, sort_order
      FROM lesson_resources
      WHERE lesson_id IN (${sql.join(lessonIds.map((id) => sql`${id}`), sql`, `)})
        AND ${contentScope('lesson_resources', scope)}
      ORDER BY lesson_id, sort_order, id
    `);
  }

  /** The stored key too — the caller needs it to drop the object on delete. */
  async findResourceById(scope: OrgScope, resourceId: number) {
    const rows = await this.db
      .select({
        id: lessonResources.id,
        lessonId: lessonResources.lessonId,
        fileKey: lessonResources.fileKey,
      })
      .from(lessonResources)
      .where(
        and(
          eq(lessonResources.id, resourceId),
          eq(lessonResources.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async nextResourceSortOrder(scope: OrgScope, lessonId: number): Promise<number> {
    const rows = await this.db.all<{ next: number }>(sql`
      SELECT COALESCE(MAX(sort_order) + 1, 0) AS next
      FROM lesson_resources
      WHERE lesson_id = ${lessonId} AND ${contentScope('lesson_resources', scope)}
    `);
    return Number(rows[0]?.next ?? 0);
  }

  /** Content: the owning course's org — the caller supplies `organizationId`. */
  async createResource(values: typeof lessonResources.$inferInsert) {
    const [created] = await this.db
      .insert(lessonResources)
      .values(values)
      .returning();
    return created;
  }

  /** Just the stored keys, for cleaning up when a lesson is deleted. */
  async listResourcesForKeys(scope: OrgScope, lessonId: number) {
    return this.db.all<{ file_key: string | null }>(sql`
      SELECT file_key FROM lesson_resources
      WHERE lesson_id = ${lessonId} AND file_key IS NOT NULL
        AND ${contentScope('lesson_resources', scope)}
    `);
  }

  async deleteResource(scope: OrgScope, resourceId: number): Promise<void> {
    await this.db
      .delete(lessonResources)
      .where(
        and(
          eq(lessonResources.id, resourceId),
          eq(lessonResources.organizationId, scope.organizationId),
        ),
      );
  }

  /* ── Session trainings ─────────────────────────────────────────────────
     A session's companion course is generated and kept in step by the
     sessions module (migration 0005). These three lookups are what lets the
     course editor refuse to edit one out from under its session.
  ────────────────────────────────────────────────────────────────────────── */

  async findSessionIdForCourse(
    scope: OrgScope,
    courseId: number,
  ): Promise<number | null> {
    const rows = await this.db.all<{ session_id: number | null }>(sql`
      SELECT session_id FROM courses
      WHERE id = ${courseId} AND ${contentScope('courses', scope)}
    `);
    return rows[0]?.session_id ?? null;
  }

  async findSessionIdForModule(
    scope: OrgScope,
    moduleId: number,
  ): Promise<number | null> {
    const rows = await this.db.all<{ session_id: number | null }>(sql`
      SELECT c.session_id FROM course_modules cm
      JOIN courses c ON c.id = cm.course_id
      WHERE cm.id = ${moduleId} AND ${contentScope('cm', scope)}
    `);
    return rows[0]?.session_id ?? null;
  }

  async findSessionIdForLesson(
    scope: OrgScope,
    lessonId: number,
  ): Promise<number | null> {
    const rows = await this.db.all<{ session_id: number | null }>(sql`
      SELECT c.session_id FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      JOIN courses c ON c.id = cm.course_id
      WHERE l.id = ${lessonId} AND ${contentScope('l', scope)}
    `);
    return rows[0]?.session_id ?? null;
  }

  /**
   * Reads a course visible to this organization — its own, OR a global one
   * owned by the platform org (§3.4).
   *
   * Callers that MUTATE must follow this with
   * `CoursesService.assertNotGlobalContent`, which turns a platform-owned row
   * into a 422 explaining it is not theirs to edit. Returning 404 here instead
   * would be simpler but wrong: the admin can legitimately see the course in
   * their Content Library, so "not found" contradicts what is on their screen.
   */
  async findById(scope: OrgScope, id: number) {
    const rows = await this.db
      .select()
      .from(courses)
      .where(
        and(
          eq(courses.id, id),
          inArray(courses.organizationId, [
            scope.organizationId,
            scope.platformOrganizationId,
          ]),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * How many of THIS org's learners are on the course.
   *
   * Org-scoped, not content-scoped, for the reason spelled out beside
   * `enrollments_count` in `listWithStats` above: the course may be
   * platform-owned and shared, but an assignment is activity and belongs to
   * exactly one tenant. Unscoped here, the detail page's header would report a
   * different figure from the library card beside it.
   */
  async enrolledCount(scope: OrgScope, courseId: number): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*) AS n FROM user_course_assignments uca
      WHERE uca.course_id = ${courseId} AND ${orgScope('uca', scope)}
    `);
    return Number(rows[0]?.n ?? 0);
  }

  /** Content: takes the OWNER's org — `scope.organizationId` for the admin creating it. */
  async createCourse(input: {
    organizationId: number;
    name: string;
    description: string | null;
    thumbnailUrl: string | null;
    isActive: boolean;
    category: string | null;
    isMandatory: boolean;
    expiryMonths: number | null;
    tags: string | null;
    feedbackEnabled: boolean;
    feedbackTemplateId: number | null;
    selfEnrol: boolean;
    certificateEnabled: boolean;
    learningObjectives: string[];
    completionRule: Record<string, unknown> | null;
    availableFrom?: string | null;
    availableUntil?: string | null;
    enrolmentRequiresApproval?: boolean;
    seatLimit?: number | null;
  }) {
    const [created] = await this.db
      .insert(courses)
      .values({
        organizationId: input.organizationId,
        name: input.name,
        description: input.description,
        thumbnailUrl: input.thumbnailUrl,
        isActive: input.isActive ? 1 : 0,
        category: input.category,
        isMandatory: input.isMandatory ? 1 : 0,
        expiryMonths: input.expiryMonths,
        tags: input.tags,
        feedbackEnabled: input.feedbackEnabled ? 1 : 0,
        feedbackTemplateId: input.feedbackTemplateId,
        selfEnrol: input.selfEnrol ? 1 : 0,
        certificateEnabled: input.certificateEnabled ? 1 : 0,
        learningObjectives: input.learningObjectives,
        completionRule: input.completionRule,
        availableFrom: input.availableFrom ?? null,
        availableUntil: input.availableUntil ?? null,
        enrolmentRequiresApproval: input.enrolmentRequiresApproval ? 1 : 0,
        seatLimit: input.seatLimit ?? null,
      })
      .returning();
    return created;
  }

  async updateCourse(
    scope: OrgScope,
    id: number,
    input: {
      name: string;
      description: string | null;
      thumbnailUrl: string | null;
      isActive: boolean;
      category: string | null;
      isMandatory: boolean;
      expiryMonths: number | null;
      tags: string | null;
      feedbackEnabled: boolean;
      feedbackTemplateId: number | null;
      selfEnrol: boolean;
      certificateEnabled: boolean;
      learningObjectives: string[];
      completionRule: Record<string, unknown> | null;
      availableFrom: string | null;
      availableUntil: string | null;
      enrolmentRequiresApproval: boolean;
      seatLimit: number | null;
    },
  ) {
    const [updated] = await this.db
      .update(courses)
      .set({
        name: input.name,
        description: input.description,
        thumbnailUrl: input.thumbnailUrl,
        isActive: input.isActive ? 1 : 0,
        category: input.category,
        isMandatory: input.isMandatory ? 1 : 0,
        expiryMonths: input.expiryMonths,
        tags: input.tags,
        feedbackEnabled: input.feedbackEnabled ? 1 : 0,
        feedbackTemplateId: input.feedbackTemplateId,
        selfEnrol: input.selfEnrol ? 1 : 0,
        certificateEnabled: input.certificateEnabled ? 1 : 0,
        learningObjectives: input.learningObjectives,
        completionRule: input.completionRule,
        availableFrom: input.availableFrom,
        availableUntil: input.availableUntil,
        enrolmentRequiresApproval: input.enrolmentRequiresApproval ? 1 : 0,
        seatLimit: input.seatLimit,
        updatedAt: sql`now()`,
      })
      .where(and(eq(courses.id, id), eq(courses.organizationId, scope.organizationId)))
      .returning();
    return updated;
  }

  /** Ids of the course's assessments (any state) — what a rule may name. */
  async courseAssessmentIds(courseId: number): Promise<number[]> {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT id FROM assessments WHERE course_id = ${courseId}
    `);
    return rows.map((r) => Number(r.id));
  }

  /**
   * Before a course's completion rule changes (0108): record everyone who is
   * complete under the CURRENT definition, so the new rule applies to new
   * completions only and never revokes one. Dated when they actually
   * completed (last lesson or first pass, whichever was later), not now; an
   * existing row keeps its date and is marked `by_rule`. Every tenant's
   * learners on the course, each row in its own org (activity).
   */
  async recordCurrentCompletions(courseId: number): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      WITH done AS (
        INSERT INTO course_completions (organization_id, user_id, course_id, by_rule, completed_at)
        SELECT uca.organization_id, uca.user_id, uca.course_id, true,
               COALESCE(GREATEST(
                 (SELECT MAX(ulc.completed_at) FROM user_lesson_completions ulc
                    JOIN lessons l ON l.id = ulc.lesson_id
                   WHERE l.course_id = uca.course_id AND ulc.user_id = uca.user_id),
                 (SELECT MIN(t.submitted_at) FROM user_assessment_attempts t
                    JOIN assessments a ON a.id = t.assessment_id
                   WHERE a.course_id = uca.course_id AND t.user_id = uca.user_id
                     AND t.is_passed = 1)
               ), now())
        FROM user_course_assignments uca
        WHERE uca.course_id = ${courseId}
          AND ${courseCompleteSql(sql`uca.course_id`, sql`uca.user_id`)}
        ON CONFLICT (organization_id, user_id, course_id)
          DO UPDATE SET by_rule = true
        RETURNING 1
      )
      SELECT COUNT(*)::int AS n FROM done
    `);
    return Number(rows[0]?.n ?? 0);
  }

  async deleteCourse(scope: OrgScope, id: number): Promise<void> {
    await this.db
      .delete(courses)
      .where(and(eq(courses.id, id), eq(courses.organizationId, scope.organizationId)));
  }

  /* ── Duplicate (brief item 11, 0113, specs/course-duplicate.md) ── */

  /**
   * Copies a course's CONTENT into a new draft, in ONE transaction: any
   * failure rolls the whole copy back, so there is never half a course.
   *
   * Copied: the course row (as "Copy of <name>", `is_active = 0`, never
   * archived), its modules, every lesson in order (staged ones stay staged),
   * lesson resources, course resources, assessments with their placement
   * remapped onto the copied module / lesson, their questions and options,
   * and the skill mapping. The completion rule's assessment ids are remapped
   * onto the copied assessments.
   *
   * NOT copied: anything about people — assignments, enrolment requests,
   * progress, lesson views, attempts, certificates, completions, feedback.
   *
   * Stored files are SHARED, not copied: the new rows carry the same keys,
   * the same thumbnail path and the same SCORM package id. Every delete
   * checks references first (MediaService.discardObject, 0113).
   *
   * The source's content rows are read `FOR SHARE` first. A concurrent delete
   * of one of them waits until this commits, and then its reference check
   * sees the copy; one that committed earlier is simply not copied. Either
   * way no object is removed while a copied row still names it.
   *
   * Content rows take the caller's org: the caller has already been refused
   * a course outside it (platform-owned).
   */
  async duplicateCourse(
    scope: OrgScope,
    sourceId: number,
    name: string,
  ): Promise<typeof courses.$inferSelect | null> {
    const orgId = scope.organizationId;
    return this.db.transaction(async (tx) => {
      const locked = await tx.execute(sql`
        SELECT id FROM courses WHERE id = ${sourceId} AND organization_id = ${orgId} FOR SHARE`);
      if (locked.rows.length === 0) return null;
      await tx.execute(sql`SELECT id FROM lessons WHERE course_id = ${sourceId} FOR SHARE`);
      await tx.execute(sql`
        SELECT lr.id FROM lesson_resources lr JOIN lessons l ON l.id = lr.lesson_id
         WHERE l.course_id = ${sourceId} FOR SHARE OF lr`);
      await tx.execute(sql`SELECT id FROM course_resources WHERE course_id = ${sourceId} FOR SHARE`);

      const [src] = await tx.select().from(courses).where(eq(courses.id, sourceId)).limit(1);
      if (!src) return null;

      const {
        id: _id, publicId: _publicId, createdAt: _createdAt, updatedAt: _updatedAt,
        archivedAt: _archivedAt, sessionId: _sessionId,
        externalCertificationId: _ext, xapiCompletionId: _xapi,
        ...courseFields
      } = src;
      const [created] = await tx
        .insert(courses)
        .values({
          ...courseFields,
          organizationId: orgId,
          name,
          // Always a draft: nobody sees the copy until an admin publishes it.
          isActive: 0,
          // Remapped below, once the copied assessments exist.
          completionRule: null,
        })
        .returning();

      // Modules, in order.
      const moduleIds = new Map<number, number>();
      const srcModules = await tx
        .select()
        .from(courseModules)
        .where(eq(courseModules.courseId, sourceId))
        .orderBy(asc(courseModules.sortOrder), asc(courseModules.id));
      for (const m of srcModules) {
        const { id, createdAt: _c, ...fields } = m;
        const [row] = await tx
          .insert(courseModules)
          .values({ ...fields, organizationId: orgId, courseId: created.id })
          .returning({ id: courseModules.id });
        moduleIds.set(id, row.id);
      }

      // Lessons — every column, so body_html, completion_method/threshold,
      // the stored keys and the SCORM package id come along — then each
      // lesson's resources.
      const lessonIds = new Map<number, number>();
      const srcLessons = await tx
        .select()
        .from(lessons)
        .where(eq(lessons.courseId, sourceId))
        .orderBy(asc(lessons.sortOrder), asc(lessons.id));
      for (const l of srcLessons) {
        const { id, publicId: _p, createdAt: _c, ...fields } = l;
        const [row] = await tx
          .insert(lessons)
          .values({
            ...fields,
            organizationId: orgId,
            courseId: created.id,
            moduleId: l.moduleId === null ? null : (moduleIds.get(l.moduleId) ?? null),
          })
          .returning({ id: lessons.id });
        lessonIds.set(id, row.id);
      }
      if (lessonIds.size > 0) {
        const srcResources = await tx
          .select()
          .from(lessonResources)
          .where(inArray(lessonResources.lessonId, [...lessonIds.keys()]))
          .orderBy(asc(lessonResources.id));
        if (srcResources.length > 0) {
          await tx.insert(lessonResources).values(
            srcResources.map(({ id: _i, createdAt: _c, ...fields }) => ({
              ...fields,
              organizationId: orgId,
              lessonId: lessonIds.get(fields.lessonId) as number,
            })),
          );
        }
      }

      // Course-wide files.
      const srcCourseResources = await tx
        .select()
        .from(courseResources)
        .where(eq(courseResources.courseId, sourceId))
        .orderBy(asc(courseResources.sortOrder), asc(courseResources.id));
      if (srcCourseResources.length > 0) {
        await tx.insert(courseResources).values(
          srcCourseResources.map(({ id: _i, createdAt: _c, ...fields }) => ({
            ...fields,
            organizationId: orgId,
            courseId: created.id,
          })),
        );
      }

      // Assessments with their placement, then questions and options.
      const assessmentIds = new Map<number, number>();
      const srcAssessments = await tx
        .select()
        .from(assessments)
        .where(eq(assessments.courseId, sourceId))
        .orderBy(asc(assessments.id));
      for (const a of srcAssessments) {
        const { id, publicId: _p, createdAt: _c, ...fields } = a;
        const moduleId = a.moduleId === null ? null : (moduleIds.get(a.moduleId) ?? null);
        const lessonId = a.lessonId === null ? null : (lessonIds.get(a.lessonId) ?? null);
        // A placement whose target is gone reads as unattached, the same
        // rule deleteModule / deleteLesson apply.
        const linkType =
          (a.linkType === 'module' && moduleId === null) || (a.linkType === 'lesson' && lessonId === null)
            ? 'none'
            : a.linkType;
        const [row] = await tx
          .insert(assessments)
          .values({ ...fields, organizationId: orgId, courseId: created.id, moduleId, lessonId, linkType })
          .returning({ id: assessments.id });
        assessmentIds.set(id, row.id);

        const questions = await tx
          .select()
          .from(assessmentQuestions)
          .where(eq(assessmentQuestions.assessmentId, id))
          .orderBy(asc(assessmentQuestions.sortOrder), asc(assessmentQuestions.id));
        for (const q of questions) {
          const { id: questionId, ...qFields } = q;
          const [qRow] = await tx
            .insert(assessmentQuestions)
            .values({ ...qFields, organizationId: orgId, assessmentId: row.id })
            .returning({ id: assessmentQuestions.id });
          const options = await tx
            .select()
            .from(assessmentOptions)
            .where(eq(assessmentOptions.questionId, questionId))
            .orderBy(asc(assessmentOptions.id));
          if (options.length > 0) {
            await tx.insert(assessmentOptions).values(
              options.map(({ id: _i, ...oFields }) => ({
                ...oFields,
                organizationId: orgId,
                questionId: qRow.id,
              })),
            );
          }
        }
      }

      // The skill mapping (0070).
      await tx.execute(sql`
        INSERT INTO course_skills (course_id, skill_id, level)
        SELECT ${created.id}, skill_id, level FROM course_skills
         WHERE course_id = ${sourceId}
         ORDER BY id`);

      // The completion rule, pointed at the copied assessments.
      const rule = remapRuleAssessments(storedCompletionRule(src.completionRule), assessmentIds);
      if (rule) {
        const [withRule] = await tx
          .update(courses)
          .set({ completionRule: rule as unknown as Record<string, unknown> })
          .where(eq(courses.id, created.id))
          .returning();
        return withRule;
      }
      return created;
    });
  }

  /* ── Modules ── */

  /** Modules for a course. Lessons are fetched in one companion query. */
  async listModules(scope: OrgScope, courseId: number) {
    return this.db.all<{
      id: number;
      course_id: number;
      title: string;
      description: string | null;
      sort_order: number;
      is_active: number;
      created_at: string;
      lessons_count: number;
    }>(sql`
      SELECT cm.*,
        (SELECT COUNT(*) FROM lessons
         WHERE module_id = cm.id AND is_active = 1) AS lessons_count
      FROM course_modules cm
      WHERE cm.course_id = ${courseId} AND ${contentScope('cm', scope)}
      ORDER BY cm.sort_order, cm.created_at
    `);
  }

  /**
   * Every active lesson across a course's modules, in one query. The legacy
   * handler ran one query per module inside a loop.
   */
  async listLessonsForCourse(scope: OrgScope, courseId: number) {
    return this.db.all<Record<string, unknown> & { module_id: number }>(sql`
      SELECT l.* FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      WHERE cm.course_id = ${courseId} AND l.is_active = 1
        AND ${contentScope('l', scope)}
      ORDER BY l.sort_order, l.created_at
    `);
  }

  async nextModuleSortOrder(scope: OrgScope, courseId: number): Promise<number> {
    const rows = await this.db.all<{ m: number | null }>(sql`
      SELECT MAX(sort_order) AS m FROM course_modules
      WHERE course_id = ${courseId} AND ${contentScope('course_modules', scope)}
    `);
    return Number(rows[0]?.m ?? 0) + 1;
  }

  /** Current state of a module — used to preserve flags the caller omitted. */
  async findModuleById(scope: OrgScope, moduleId: number) {
    const rows = await this.db
      .select()
      .from(courseModules)
      .where(
        and(
          eq(courseModules.id, moduleId),
          eq(courseModules.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /** Content: takes the OWNER's org — the owning course's org. */
  async createModule(input: {
    organizationId: number;
    courseId: number;
    title: string;
    description: string | null;
    sortOrder: number;
  }) {
    const [created] = await this.db
      .insert(courseModules)
      .values({
        organizationId: input.organizationId,
        courseId: input.courseId,
        title: input.title,
        description: input.description,
        sortOrder: input.sortOrder,
      })
      .returning();
    return created;
  }

  async updateModule(
    scope: OrgScope,
    id: number,
    input: {
      title: string;
      description: string | null;
      isActive: boolean;
      sortOrder: number;
    },
  ) {
    const [updated] = await this.db
      .update(courseModules)
      .set({
        title: input.title,
        description: input.description,
        isActive: input.isActive ? 1 : 0,
        // Modules carry a sort_order the Outline numbers them by, and
        // nothing could change it until now — the column existed, the DTO did
        // not. The service passes the current value when the caller omits it,
        // so an ordinary title edit cannot shuffle the course.
        sortOrder: input.sortOrder,
      })
      .where(
        and(
          eq(courseModules.id, id),
          eq(courseModules.organizationId, scope.organizationId),
        ),
      )
      .returning();
    return updated;
  }

  async deleteModule(scope: OrgScope, id: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      // An assessment placed on this module becomes unattached ("none"), never
      // deleted (CONTEXT.md Placement). The foreign key alone would null
      // module_id and leave link_type saying "module". The module's lessons
      // survive as staged lessons, so assessments placed on them are kept.
      await tx.execute(sql`
        UPDATE assessments SET link_type = 'none', module_id = NULL
         WHERE module_id = ${id} AND link_type = 'module'
           AND organization_id = ${scope.organizationId}`);
      await tx
        .delete(courseModules)
        .where(
          and(
            eq(courseModules.id, id),
            eq(courseModules.organizationId, scope.organizationId),
          ),
        );
    });
  }

  /* ── Lessons ── */

  async listLessonsByModule(scope: OrgScope, moduleId: number) {
    // The package's standard rides along (scorm, tincan or cmi5, 0091) so the
    // editor can label an xAPI package lesson as such; a lesson stores both as
    // content_type 'scorm' (the shared package path), so the label comes from here.
    return this.db
      .select({ ...getTableColumns(lessons), packageStandard: scormPackages.standard })
      .from(lessons)
      .leftJoin(scormPackages, eq(scormPackages.id, lessons.scormPackageId))
      .where(
        and(
          eq(lessons.moduleId, moduleId),
          eq(lessons.organizationId, scope.organizationId),
        ),
      )
      .orderBy(asc(lessons.sortOrder), asc(lessons.createdAt));
  }

  async findLessonById(scope: OrgScope, id: number) {
    const rows = await this.db
      .select()
      .from(lessons)
      .where(and(eq(lessons.id, id), eq(lessons.organizationId, scope.organizationId)))
      .limit(1);
    return rows[0] ?? null;
  }

  async nextLessonSortOrder(scope: OrgScope, moduleId: number): Promise<number> {
    const rows = await this.db.all<{ m: number | null }>(sql`
      SELECT MAX(sort_order) AS m FROM lessons
      WHERE module_id = ${moduleId} AND ${contentScope('lessons', scope)}
    `);
    return Number(rows[0]?.m ?? 0) + 1;
  }

  /** Content: takes the OWNER's org — the caller supplies `organizationId`. */
  /**
   * Next sort order among a course's STAGED lessons (no module).
   *
   * Separate from `nextLessonSortOrder`, which orders within one module: a
   * staged lesson is not in a module, so there is nothing there to order it
   * against.
   */
  /**
   * Every lesson in a course, module-linked and staged alike, with the module
   * it sits in. One query — the authoring page shows both lists at once and
   * two reads would let them disagree mid-render.
   */
  async listCourseLessons(scope: OrgScope, courseId: number) {
    return this.db.all<Record<string, unknown> & { id: number }>(sql`
      SELECT l.*, cm.title AS module_title, cm.sort_order AS module_sort_order,
             (SELECT COUNT(*)::int FROM lesson_resources lr
               WHERE lr.lesson_id = l.id) AS resource_count,
             (SELECT COUNT(*)::int FROM assessments a
               WHERE a.lesson_id = l.id AND a.is_active = 1) AS assessment_count,
             -- scorm | tincan | cmi5 (0091): labels an xAPI package lesson in the editor
             (SELECT sp.standard FROM scorm_packages sp
               WHERE sp.id = l.scorm_package_id) AS package_standard
      FROM lessons l
      LEFT JOIN course_modules cm ON cm.id = l.module_id
      WHERE l.course_id = ${courseId} AND ${orgScope('l', scope)}
      ORDER BY cm.sort_order NULLS FIRST, l.sort_order, l.id
    `);
  }

  /**
   * Link a lesson to a module, or unlink it (null).
   *
   * Scoped on BOTH the lesson and — when linking — the target module, so a
   * lesson cannot be moved into another tenant's module, and a module id from
   * another course is refused by the service before it reaches here.
   */
  async setLessonModule(
    scope: OrgScope,
    lessonId: number,
    moduleId: number | null,
    sortOrder: number,
  ) {
    const [updated] = await this.db
      .update(lessons)
      .set({ moduleId, sortOrder })
      .where(
        and(
          eq(lessons.id, lessonId),
          eq(lessons.organizationId, scope.organizationId),
        ),
      )
      .returning();
    return updated ?? null;
  }

  async nextCourseLessonSortOrder(
    scope: OrgScope,
    courseId: number,
  ): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COALESCE(MAX(l.sort_order), 0) + 1 AS n
      FROM lessons l
      WHERE l.course_id = ${courseId}
        AND l.module_id IS NULL
        AND ${orgScope('l', scope)}
    `);
    return Number(rows[0]?.n ?? 1);
  }

  /**
   * The handful of facts a course email states, in ONE query.
   *
   * An assignment email is sent to a whole department at once, so this is
   * read once per ACTION, never once per learner — the figures are
   * properties of the course, not of the person receiving it.
   *
   * Four correlated subqueries rather than four round trips (§7.1). They
   * are display values: the caller turns them into label/value strings and
   * freezes them onto the outbox row (0041), so nothing here is queried
   * again when the mail is finally sent.
   */
  async courseEmailFacts(scope: OrgScope, courseId: number) {
    const [row] = await this.db.all<{
      lesson_count: number;
      total_minutes: number | null;
      assessment_count: number;
      journey_titles: string | null;
    }>(sql`
      SELECT
        (SELECT COUNT(*) FROM lessons l
           JOIN course_modules cm ON cm.id = l.module_id
          WHERE cm.course_id = ${courseId}
            AND l.is_active = 1 AND cm.is_active = 1)        AS lesson_count,
        (SELECT SUM(l.duration_minutes) FROM lessons l
           JOIN course_modules cm ON cm.id = l.module_id
          WHERE cm.course_id = ${courseId}
            AND l.is_active = 1 AND cm.is_active = 1)        AS total_minutes,
        (SELECT COUNT(*) FROM assessments a
          WHERE a.course_id = ${courseId} AND a.is_active = 1) AS assessment_count,
        -- Comma-separated because a course can sit in more than one path,
        -- and naming them all is shorter than a second query for a case
        -- that is almost always zero or one.
        (SELECT STRING_AGG(j.title, ', ' ORDER BY j.title)
           FROM journey_courses jc
           JOIN journeys j ON j.id = jc.journey_id
          WHERE jc.course_id = ${courseId})                  AS journey_titles
    `);
    return {
      lessonCount: Number(row?.lesson_count ?? 0),
      totalMinutes: row?.total_minutes === null || row?.total_minutes === undefined
        ? null : Number(row.total_minutes),
      assessmentCount: Number(row?.assessment_count ?? 0),
      journeyTitles: row?.journey_titles ?? null,
    };
  }

  async createLesson(values: typeof lessons.$inferInsert) {
    const [created] = await this.db.insert(lessons).values(values).returning();
    return created;
  }

  async updateLesson(
    scope: OrgScope,
    id: number,
    values: Partial<typeof lessons.$inferInsert>,
  ) {
    const [updated] = await this.db
      .update(lessons)
      .set(values)
      .where(and(eq(lessons.id, id), eq(lessons.organizationId, scope.organizationId)))
      .returning();
    return updated;
  }

  async deleteLesson(scope: OrgScope, id: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      // Same rule as deleteModule: a lesson-placed assessment becomes "none".
      await tx.execute(sql`
        UPDATE assessments SET link_type = 'none', lesson_id = NULL
         WHERE lesson_id = ${id} AND link_type = 'lesson'
           AND organization_id = ${scope.organizationId}`);
      await tx
        .delete(lessons)
        .where(and(eq(lessons.id, id), eq(lessons.organizationId, scope.organizationId)));
    });
  }

  /* ── Assignments ── */

  async listAssignments(scope: OrgScope, courseId: number) {
    return this.db.all<Record<string, unknown> & { user_id: number }>(sql`
      SELECT uca.*, u.first_name, u.last_name, u.email,
        (SELECT COUNT(*) FROM user_lesson_completions ulc
         JOIN lessons l ON l.id = ulc.lesson_id
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = ${courseId}
           AND ulc.user_id = uca.user_id) AS completed_lessons,
        (SELECT COUNT(*) FROM lessons l
         JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = ${courseId}
           AND l.is_active = 1 AND cm.is_active = 1) AS total_lessons
      FROM user_course_assignments uca
      JOIN users u ON u.id = uca.user_id
      WHERE uca.course_id = ${courseId} AND ${orgScope('uca', scope)}
      ORDER BY uca.assigned_at DESC
    `);
  }

  /**
   * SCORM tracking for every learner on this course, grouped in the service.
   * Scoped through `course_modules`, the tenant-owned table this module owns —
   * that alone keeps a foreign course's tracking rows out of the join.
   */
  async listScormResultsForCourse(scope: OrgScope, courseId: number) {
    return this.db.all<Record<string, unknown> & { user_id: number }>(sql`
      SELECT st.user_id, st.package_id, sp.title AS package_title,
             st.lesson_status, st.completion_status, st.success_status,
             st.score_raw, st.score_max, st.total_time
      FROM scorm_tracking st
      JOIN scorm_packages sp ON sp.id = st.package_id
      JOIN lessons l ON l.scorm_package_id = st.package_id
      JOIN course_modules cm ON cm.id = l.module_id
      WHERE cm.course_id = ${courseId} AND ${contentScope('cm', scope)}
        -- Defence in depth: the activity->content edge has no composite FK, so
        -- scope the package too rather than trusting the lesson link (§3.5).
        AND ${contentScope('sp', scope)}
    `);
  }

  /**
   * Narrows caller-supplied learner ids to this organization.
   *
   * The composite FK would reject a foreign id, but as a constraint violation:
   * one bad id fails the whole batch and the admin gets "Internal server
   * error" instead of a 404 that names the problem.
   */
  async filterLearnersInOrg(
    scope: OrgScope,
    userIds: number[],
  ): Promise<number[]> {
    if (userIds.length === 0) return [];
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT id FROM users
      WHERE id IN ${idList(userIds)} AND role = 'learner' AND ${orgScope('users', scope)}
    `);
    return rows.map((r) => Number(r.id));
  }

  async findLearner(scope: OrgScope, userId: number) {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT id FROM users
      WHERE id = ${userId} AND role = 'learner' AND ${orgScope('users', scope)}
    `);
    return rows[0] ?? null;
  }

  async findAssignment(scope: OrgScope, userId: number, courseId: number) {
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
    return rows[0] ?? null;
  }

  /**
   * Assigns many learners in ONE statement, inside the seat check (0112).
   *
   * "Assign all" for a department used to be a client-side loop issuing a
   * request per learner — 20 round trips for 20 people, each able to fail
   * independently and leave the department half-assigned. Already-assigned
   * learners are skipped by the UNIQUE(user_id, course_id) conflict rather
   * than by filtering them first, so the caller does not need to know who is
   * already enrolled.
   *
   * Seat limit: with `seatLimit` set, the count and the insert run in one
   * transaction under an advisory lock on the course, so two admins (or two
   * learners) racing for the last seat cannot both get it. All or nothing:
   * if the NEW learners do not fit, nothing is written and the `full`
   * refusal is returned. Every assignment in the org counts, completed ones
   * included (a completion keeps its seat). Learners already on the course
   * need no new seat.
   *
   * Pending enrolment requests of the learners assigned here are settled as
   * approved by `decidedBy` in the same transaction: an assignment, however it
   * was made, answers the request.
   *
   * Activity: takes the ASSIGNED learners' org, which is `scope` here — the
   * admin's own org, already the one every candidate learner was verified
   * against.
   */
  async createAssignments(input: {
    organizationId: number;
    userIds: number[];
    courseId: number;
    assignedBy: number;
    dueDate: string | null;
    seatLimit?: number | null;
    courseName?: string | null;
    decidedBy?: number;
  }): Promise<{ inserted: number; refusal: AvailabilityRefusal | null }> {
    if (input.userIds.length === 0) return { inserted: 0, refusal: null };

    return this.db.transaction(async (tx) => {
      if (input.seatLimit !== null && input.seatLimit !== undefined) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${SEAT_LOCK_NAMESPACE}::int, ${input.courseId}::int)`);
        const counts = await tx.execute(sql`
          SELECT
            (SELECT COUNT(*)::int FROM user_course_assignments
              WHERE course_id = ${input.courseId} AND organization_id = ${input.organizationId}) AS taken,
            (SELECT COUNT(*)::int FROM users u
              WHERE u.id IN ${idList(input.userIds)}
                AND NOT EXISTS (SELECT 1 FROM user_course_assignments a
                                 WHERE a.user_id = u.id AND a.course_id = ${input.courseId})) AS adding
        `);
        const row = (counts.rows[0] ?? {}) as { taken?: number; adding?: number };
        const refusal = seatRefusal(
          { seatLimit: input.seatLimit, name: input.courseName ?? null },
          Number(row.taken ?? 0),
          Number(row.adding ?? 0),
        );
        if (refusal) return { inserted: 0, refusal };
      }

      const inserted = await this.insertAssignmentRows(tx, input);
      await this.settlePendingRequests(tx, {
        organizationId: input.organizationId,
        courseId: input.courseId,
        userIds: input.userIds,
        decidedBy: input.decidedBy ?? input.assignedBy,
      });
      return { inserted, refusal: null };
    });
  }

  private async insertAssignmentRows(
    tx: Tx,
    input: {
      organizationId: number;
      userIds: number[];
      courseId: number;
      assignedBy: number;
      dueDate: string | null;
    },
  ): Promise<number> {
    const rows = await tx
      .insert(userCourseAssignments)
      .values(
        input.userIds.map((userId) => ({
          organizationId: input.organizationId,
          userId,
          courseId: input.courseId,
          assignedBy: input.assignedBy,
          dueDate: input.dueDate,
        })),
      )
      /**
       * A direct assignment CLEARS `source_journey_id`, and APPLIES a supplied
       * due date.
       *
       * `source_journey_id`: the row may already exist because a journey put
       * it there, in which case it is gated by that journey's sequence. An
       * admin assigning by hand is deliberately opening it — a course is never
       * locked globally, only its position inside a journey is (§10.11).
       * `DO NOTHING` left the lock in place and the admin's action silently
       * did nothing.
       *
       * `due_date`: COALESCE, so a SUPPLIED date overwrites the existing one
       * and an OMITTED one leaves it alone. This previously set only
       * `source_journey_id`, which meant re-assigning a course to somebody who
       * already had it ignored the deadline entirely — the common case when an
       * admin re-runs an assignment precisely to move the date. Blanking the
       * field must not wipe a date that is already there, which is the same
       * omitted-vs-explicit rule §10.10 applies to thumbnails.
       */
      .onConflictDoUpdate({
        target: [userCourseAssignments.userId, userCourseAssignments.courseId],
        set: {
          sourceJourneyId: null,
          dueDate: sql`COALESCE(EXCLUDED.due_date, ${userCourseAssignments.dueDate})`,
        },
      })
      // `xmax = 0` is true only for a row this statement INSERTED; a row it
      // updated through the conflict clause (a learner already on the
      // course) reports false, so the count is newly assigned learners only.
      .returning({ inserted: sql<boolean>`(xmax = 0)` });

    return rows.filter((r) => r.inserted).length;
  }

  /** Marks these learners' pending requests for the course approved. */
  private async settlePendingRequests(
    tx: Tx,
    input: { organizationId: number; courseId: number; userIds: number[]; decidedBy: number },
  ): Promise<void> {
    await tx.execute(sql`
      UPDATE course_enrolment_requests
         SET status = 'approved', decided_at = now(), decided_by = ${input.decidedBy}
       WHERE organization_id = ${input.organizationId}
         AND course_id = ${input.courseId}
         AND user_id IN ${idList(input.userIds)}
         AND status = 'pending'
    `);
  }

  /** One learner; same rules and same seat check as `createAssignments`. */
  async createAssignment(input: {
    organizationId: number;
    userId: number;
    courseId: number;
    assignedBy: number;
    dueDate: string | null;
    seatLimit?: number | null;
    courseName?: string | null;
    decidedBy?: number;
  }): Promise<{ inserted: number; refusal: AvailabilityRefusal | null }> {
    const { userId, ...rest } = input;
    return this.createAssignments({ ...rest, userIds: [userId] });
  }

  /* ── Enrolment requests (0112) ── */

  /** How many of these learners do not yet hold the course. */
  async countWithoutAssignment(courseId: number, userIds: number[]): Promise<number> {
    if (userIds.length === 0) return 0;
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM users u
       WHERE u.id IN ${idList(userIds)}
         AND NOT EXISTS (SELECT 1 FROM user_course_assignments a
                          WHERE a.user_id = u.id AND a.course_id = ${courseId})
    `);
    return Number(rows[0]?.n ?? 0);
  }

  /** Seats taken in this org: every assignment, completed ones included. */
  async seatsTaken(scope: OrgScope, courseId: number): Promise<number> {
    return this.enrolledCount(scope, courseId);
  }

  async pendingRequestCount(scope: OrgScope, courseId: number): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM course_enrolment_requests r
       WHERE r.course_id = ${courseId} AND r.status = 'pending' AND ${orgScope('r', scope)}
    `);
    return Number(rows[0]?.n ?? 0);
  }

  async findPendingRequest(scope: OrgScope, userId: number, courseId: number) {
    const rows = await this.db.all<{ id: number; requested_at: string }>(sql`
      SELECT r.id, r.requested_at FROM course_enrolment_requests r
       WHERE r.user_id = ${userId} AND r.course_id = ${courseId}
         AND r.status = 'pending' AND ${orgScope('r', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * A pending request, once. The partial unique index makes a second tab or a
   * double press return the existing row instead of a second one.
   */
  async createRequest(
    scope: OrgScope,
    userId: number,
    courseId: number,
  ): Promise<{ id: number; created: boolean }> {
    const rows = await this.db.all<{ id: number }>(sql`
      INSERT INTO course_enrolment_requests (organization_id, course_id, user_id)
      VALUES (${scope.organizationId}, ${courseId}, ${userId})
      ON CONFLICT (organization_id, user_id, course_id) WHERE status = 'pending' DO NOTHING
      RETURNING id
    `);
    if (rows[0]) return { id: Number(rows[0].id), created: true };
    const existing = await this.findPendingRequest(scope, userId, courseId);
    return { id: Number(existing?.id), created: false };
  }

  async listRequests(
    scope: OrgScope,
    courseId: number,
    status: 'pending' | 'approved' | 'rejected' | 'all',
  ) {
    return this.db.all<{
      id: number;
      course_id: number;
      status: string;
      requested_at: string;
      decided_at: string | null;
      decision_reason: string | null;
      user_id: number;
      first_name: string | null;
      last_name: string | null;
      email: string;
      department: string | null;
      decided_by_id: number | null;
      decided_by_first_name: string | null;
      decided_by_last_name: string | null;
    }>(sql`
      SELECT r.id, r.course_id, r.status, r.requested_at, r.decided_at, r.decision_reason,
             u.id AS user_id, u.first_name, u.last_name, u.email, u.department,
             d.id AS decided_by_id, d.first_name AS decided_by_first_name,
             d.last_name AS decided_by_last_name
        FROM course_enrolment_requests r
        JOIN users u ON u.id = r.user_id
        LEFT JOIN users d ON d.id = r.decided_by
       WHERE r.course_id = ${courseId}
         AND ${orgScope('r', scope)}
         ${status === 'all' ? sql`` : sql`AND r.status = ${status}`}
       ORDER BY (r.status = 'pending') DESC, r.requested_at DESC, r.id DESC
       LIMIT 500
    `);
  }

  async findRequest(scope: OrgScope, courseId: number, requestId: number) {
    const rows = await this.db.all<{ id: number; user_id: number; status: string }>(sql`
      SELECT r.id, r.user_id, r.status FROM course_enrolment_requests r
       WHERE r.id = ${requestId} AND r.course_id = ${courseId} AND ${orgScope('r', scope)}
    `);
    return rows[0] ?? null;
  }

  /** Rejects a request that is still pending. False when somebody decided it first. */
  async rejectRequest(
    scope: OrgScope,
    requestId: number,
    decidedBy: number,
    reason: string | null,
  ): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      UPDATE course_enrolment_requests r
         SET status = 'rejected', decided_at = now(), decided_by = ${decidedBy},
             decision_reason = ${reason}
       WHERE r.id = ${requestId} AND r.status = 'pending' AND ${orgScope('r', scope)}
      RETURNING r.id
    `);
    return rows.length > 0;
  }

  async updateAssignmentDueDate(
    scope: OrgScope,
    userId: number,
    courseId: number,
    dueDate: string,
  ): Promise<void> {
    await this.db
      .update(userCourseAssignments)
      .set({ dueDate })
      .where(
        and(
          eq(userCourseAssignments.userId, userId),
          eq(userCourseAssignments.courseId, courseId),
          eq(userCourseAssignments.organizationId, scope.organizationId),
        ),
      );
  }

  async deleteAssignment(scope: OrgScope, assignmentId: number): Promise<void> {
    await this.db
      .delete(userCourseAssignments)
      .where(
        and(
          eq(userCourseAssignments.id, assignmentId),
          eq(userCourseAssignments.organizationId, scope.organizationId),
        ),
      );
  }
}
