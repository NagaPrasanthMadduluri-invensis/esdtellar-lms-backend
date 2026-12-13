import { Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { idList } from '@/database/id-list';
import { contentScope, type OrgScope } from '@/database/org-scope';

export interface ReadinessLessonRow {
  id: number;
  title: string;
  content_type: string;
  module_id: number | null;
  module_title: string | null;
  is_active: number;
}

export interface ReadinessSourceRow {
  asset_ref: string;
  lesson_id: number | null;
  content_type: string;
  status: string;
  status_reason: string | null;
  chunk_count: number;
  quarantined_blocks: number;
  suspicious_blocks: number;
  indexed_at: string | null;
  pages: number;
  sections: number;
  seconds: number;
  units: number;
  unit_kind: string | null;
  pictures: number;
  read_facts: unknown;
  document_name: string | null;
  file_name: string | null;
  resource_title: string | null;
  resource_source: string | null;
}

/**
 * Admin reads of the tutor's index status. CONTENT reads: everything is
 * filtered with `contentScope`, so an admin sees their own and platform
 * courses and nothing else.
 */
@Injectable()
export class TutorReadinessRepository {
  constructor(private readonly database: DatabaseService) {}

  async lesson(scope: OrgScope, lessonId: number): Promise<(ReadinessLessonRow & { course_id: number }) | null> {
    const rows = await this.database.db.all<ReadinessLessonRow & { course_id: number }>(sql`
      SELECT l.id, l.title, l.content_type, l.module_id, cm.title AS module_title, l.is_active, l.course_id
      FROM lessons l LEFT JOIN course_modules cm ON cm.id = l.module_id
      WHERE l.id = ${lessonId} AND ${contentScope('l', scope)}
    `);
    return rows[0] ?? null;
  }

  async course(scope: OrgScope, courseId: number): Promise<{ id: number; name: string } | null> {
    const rows = await this.database.db.all<{ id: number; name: string }>(sql`
      SELECT c.id, c.name FROM courses c WHERE c.id = ${courseId} AND ${contentScope('c', scope)}
    `);
    return rows[0] ?? null;
  }

  /** The course's lessons in learner order; staged ones last. */
  async lessonsOfCourse(scope: OrgScope, courseId: number): Promise<ReadinessLessonRow[]> {
    return this.database.db.all<ReadinessLessonRow>(sql`
      SELECT l.id, l.title, l.content_type, l.module_id, cm.title AS module_title, l.is_active
      FROM lessons l LEFT JOIN course_modules cm ON cm.id = l.module_id
      WHERE l.course_id = ${courseId} AND ${contentScope('l', scope)}
      ORDER BY cm.sort_order NULLS LAST, cm.id, l.sort_order, l.id
    `);
  }

  /** Whether this org has the tutor on (platform content is always read). */
  async tutorEnabled(organizationId: number): Promise<boolean> {
    const rows = await this.database.db.all<{ enabled: boolean }>(sql`
      SELECT (ai_tutor_enabled = 1) AS enabled FROM organizations WHERE id = ${organizationId}
    `);
    return rows[0]?.enabled === true;
  }

  private sources(scope: OrgScope, where: SQL): Promise<ReadinessSourceRow[]> {
    return this.database.db.all<ReadinessSourceRow>(sql`
      SELECT s.asset_ref, s.lesson_id, s.content_type, s.status, s.status_reason, s.chunk_count,
             s.quarantined_blocks, s.suspicious_blocks, s.indexed_at, s.read_facts,
             COALESCE(u.pages, 0) AS pages, COALESCE(u.sections, 0) AS sections, COALESCE(u.seconds, 0) AS seconds,
             COALESCE(u.units, 0) AS units, u.unit_kind, COALESCE(u.pictures, 0) AS pictures,
             l.document_name, COALESCE(lr.file_name, cr.file_name) AS file_name,
             COALESCE(lr.title, cr.title) AS resource_title, COALESCE(lr.source, cr.source) AS resource_source
      FROM ai_content_sources s
      LEFT JOIN LATERAL (
        SELECT count(DISTINCT c.locator->>'page_number') FILTER (WHERE c.locator->>'page_number' IS NOT NULL AND c.content_type <> 'scorm') AS pages,
               count(DISTINCT COALESCE(c.locator->>'heading_anchor_id', 'p' || (c.locator->>'paragraph_index')))
                 FILTER (WHERE c.content_type = 'article') AS sections,
               max((c.locator->>'end_seconds')::int) AS seconds,
               -- A script-data course mixes modules, screens, videos and guides: its screens are counted.
               CASE WHEN count(DISTINCT c.locator->>'unit_kind') FILTER (WHERE c.content_type = 'scorm') > 1
                         AND bool_or(c.locator->>'unit_kind' = 'screen')
                    THEN count(DISTINCT (c.locator->>'sco_id') || ':' || (c.locator->>'unit_index'))
                           FILTER (WHERE c.content_type = 'scorm' AND c.locator->>'unit_kind' = 'screen')
                    ELSE count(DISTINCT (c.locator->>'sco_id') || ':' || COALESCE(c.locator->>'unit_kind', '') || ':' || (c.locator->>'unit_index'))
                           FILTER (WHERE c.content_type = 'scorm') END AS units,
               CASE WHEN count(DISTINCT c.locator->>'unit_kind') FILTER (WHERE c.content_type = 'scorm') = 1
                    THEN max(c.locator->>'unit_kind') FILTER (WHERE c.content_type = 'scorm')
                    WHEN bool_or(c.locator->>'unit_kind' = 'screen') THEN 'screen' END AS unit_kind,
               count(DISTINCT c.locator->>'asset_id') FILTER (WHERE c.locator->>'asset_id' IS NOT NULL) AS pictures
        FROM ai_content_chunks c WHERE c.source_id = s.id
      ) u ON true
      LEFT JOIN lessons l ON l.id = s.lesson_id AND s.asset_ref LIKE 'lesson:%'
      LEFT JOIN lesson_resources lr ON s.asset_ref = 'resource:' || lr.id
      LEFT JOIN course_resources cr ON s.asset_ref = 'course_resource:' || cr.id
      WHERE ${contentScope('s', scope)} AND ${where}
      ORDER BY s.lesson_id NULLS LAST, s.asset_ref
    `);
  }

  sourcesOfLessons(scope: OrgScope, lessonIds: number[]): Promise<ReadinessSourceRow[]> {
    if (!lessonIds.length) return Promise.resolve([]);
    return this.sources(scope, sql`s.lesson_id IN ${idList(lessonIds)}`);
  }

  courseFileSources(scope: OrgScope, courseId: number): Promise<ReadinessSourceRow[]> {
    return this.sources(scope, sql`s.course_id = ${courseId} AND s.lesson_id IS NULL`);
  }
}
