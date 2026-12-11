import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';
import { courseResources } from '@/database/schema';

/** What every course-resource response carries. Never the storage key. */
export interface CourseResourceSqlRow {
  id: number;
  course_id: number;
  title: string;
  resource_type: string;
  source: string;
  file_name: string | null;
  file_size_bytes: number | null;
  mime_type: string | null;
  url: string | null;
  sort_order: number;
  created_at: string;
}

/**
 * Course-wide files (0110). The course-level twin of the lesson-resource
 * reads in `CoursesRepository` / `MediaRepository`, kept in its own module so
 * the courses core is untouched.
 */
@Injectable()
export class CourseResourcesRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * The course, if this org can see it: its own or a platform course
   * (`contentScope`). Callers that MUTATE refuse a platform course with 422,
   * the same rule as every other course write.
   */
  async findCourse(scope: OrgScope, courseId: number) {
    const rows = await this.db.all<{
      id: number;
      organization_id: number;
      session_id: number | null;
      external_certification_id: number | null;
    }>(sql`
      SELECT id, organization_id, session_id, external_certification_id
      FROM courses c
      WHERE c.id = ${courseId} AND ${contentScope('c', scope)}
    `);
    return rows[0] ?? null;
  }

  async list(scope: OrgScope, courseId: number) {
    return this.db.all<CourseResourceSqlRow>(sql`
      SELECT id, course_id, title, resource_type, source, file_name,
             file_size_bytes, mime_type, url, sort_order, created_at
      FROM course_resources r
      WHERE r.course_id = ${courseId} AND ${contentScope('r', scope)}
      ORDER BY r.sort_order, r.id
    `);
  }

  async nextSortOrder(scope: OrgScope, courseId: number): Promise<number> {
    const rows = await this.db.all<{ next: number }>(sql`
      SELECT COALESCE(MAX(sort_order) + 1, 0) AS next
      FROM course_resources r
      WHERE r.course_id = ${courseId} AND ${orgScope('r', scope)}
    `);
    return Number(rows[0]?.next ?? 0);
  }

  /** Content: the owning course's org — the caller supplies `organizationId`. */
  async create(values: typeof courseResources.$inferInsert) {
    const [created] = await this.db.insert(courseResources).values(values).returning();
    return created;
  }

  /**
   * One of THIS org's resources, with its key (the caller drops the object
   * after the row) and the course's session link. Another org's — including a
   * platform course's — is not found, so a delete can never reach it.
   */
  async findOwned(scope: OrgScope, resourceId: number) {
    const rows = await this.db.all<{
      id: number;
      course_id: number;
      file_key: string | null;
      session_id: number | null;
      external_certification_id: number | null;
    }>(sql`
      SELECT r.id, r.course_id, r.file_key, c.session_id, c.external_certification_id
      FROM course_resources r
      JOIN courses c ON c.id = r.course_id
      WHERE r.id = ${resourceId} AND ${orgScope('r', scope)}
    `);
    return rows[0] ?? null;
  }

  async delete(scope: OrgScope, resourceId: number): Promise<void> {
    await this.db
      .delete(courseResources)
      .where(
        and(
          eq(courseResources.id, resourceId),
          eq(courseResources.organizationId, scope.organizationId),
        ),
      );
  }

  /**
   * A resource for the Admin (Files tab, course preview): anything in the
   * Admin's content scope. No assignment needed to audit a course.
   */
  async findForAdmin(scope: OrgScope, resourceId: number) {
    const rows = await this.db.all<{
      id: number;
      title: string;
      source: string;
      file_key: string | null;
      file_name: string | null;
      mime_type: string | null;
      url: string | null;
    }>(sql`
      SELECT r.id, r.title, r.source, r.file_key, r.file_name, r.mime_type, r.url
      FROM course_resources r
      WHERE r.id = ${resourceId} AND ${contentScope('r', scope)}
    `);
    return rows[0] ?? null;
  }

  /**
   * A resource plus whether this learner is enrolled on its course, in ONE
   * round trip — the shape of `MediaRepository.findResourceForLearner`. The
   * course must be published (`is_active = 1`), the same condition the
   * learner course page reads it under.
   */
  async findForLearner(scope: OrgScope, resourceId: number, userId: number) {
    const rows = await this.db.all<{
      id: number;
      course_id: number;
      title: string;
      source: string;
      file_key: string | null;
      file_name: string | null;
      mime_type: string | null;
      url: string | null;
      assigned: number;
    }>(sql`
      SELECT r.id, r.course_id, r.title, r.source, r.file_key, r.file_name,
             r.mime_type, r.url,
             (SELECT COUNT(*) FROM user_course_assignments uca
               WHERE uca.user_id = ${userId}
                 AND uca.course_id = r.course_id
                 AND ${orgScope('uca', scope)}) AS assigned
      FROM course_resources r
      JOIN courses c ON c.id = r.course_id
      WHERE r.id = ${resourceId} AND c.is_active = 1
        AND ${contentScope('r', scope)}
    `);
    return rows[0] ?? null;
  }
}
