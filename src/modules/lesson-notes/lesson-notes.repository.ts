import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';

export interface NoteRow {
  id: number;
  lesson_id: number;
  body: string;
  video_seconds: number | null;
  created_at: string;
  updated_at: string;
}

export interface CourseNoteRow extends NoteRow {
  lesson_title: string;
  lesson_order: number;
}

/**
 * Every query over `lesson_notes` (0128). ACTIVITY: always the learner's own
 * org and the learner's own rows, so every read and write names both.
 */
@Injectable()
export class LessonNotesRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * The lesson's course, when the learner may take notes on it: the lesson is
   * live content of their org (or the platform) and the course is assigned
   * to them. Null otherwise (the caller answers 404).
   */
  async lessonCourseFor(scope: OrgScope, userId: number, lessonId: number): Promise<number | null> {
    const rows = await this.db.all<{ course_id: number }>(sql`
      SELECT cm.course_id
        FROM lessons l
        JOIN course_modules cm ON cm.id = l.module_id
        JOIN courses c ON c.id = cm.course_id
       WHERE l.id = ${lessonId} AND l.is_active = 1 AND cm.is_active = 1
         AND ${contentScope('c', scope)}
         AND EXISTS (SELECT 1 FROM user_course_assignments uca
                      WHERE uca.course_id = c.id AND uca.user_id = ${userId}
                        AND ${orgScope('uca', scope)})
       LIMIT 1
    `);
    return rows[0] ? Number(rows[0].course_id) : null;
  }

  /** The course's name, when it is assigned to the learner. */
  async assignedCourse(scope: OrgScope, userId: number, courseId: number) {
    const rows = await this.db.all<{ id: number; name: string }>(sql`
      SELECT c.id, c.name
        FROM courses c
       WHERE c.id = ${courseId} AND ${contentScope('c', scope)}
         AND EXISTS (SELECT 1 FROM user_course_assignments uca
                      WHERE uca.course_id = c.id AND uca.user_id = ${userId}
                        AND ${orgScope('uca', scope)})
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  async listForLesson(scope: OrgScope, userId: number, lessonId: number): Promise<NoteRow[]> {
    return this.db.all<NoteRow>(sql`
      SELECT n.id, n.lesson_id, n.body, n.video_seconds, n.created_at, n.updated_at
        FROM lesson_notes n
       WHERE ${orgScope('n', scope)} AND n.user_id = ${userId} AND n.lesson_id = ${lessonId}
       ORDER BY n.created_at DESC, n.id DESC
    `);
  }

  /** Every note in a course, in lesson order (modules, then lessons), oldest first within a lesson. */
  async listForCourse(scope: OrgScope, userId: number, courseId: number): Promise<CourseNoteRow[]> {
    return this.db.all<CourseNoteRow>(sql`
      WITH ordered AS (
        SELECT l.id, l.title,
               ROW_NUMBER() OVER (ORDER BY cm.sort_order, cm.created_at, l.sort_order, l.created_at, l.id)::int AS lesson_order
          FROM lessons l
          JOIN course_modules cm ON cm.id = l.module_id
         WHERE cm.course_id = ${courseId}
      )
      SELECT n.id, n.lesson_id, o.title AS lesson_title, o.lesson_order,
             n.body, n.video_seconds, n.created_at, n.updated_at
        FROM lesson_notes n
        JOIN ordered o ON o.id = n.lesson_id
       WHERE ${orgScope('n', scope)} AND n.user_id = ${userId}
       ORDER BY o.lesson_order, n.video_seconds NULLS LAST, n.created_at, n.id
    `);
  }

  async create(scope: OrgScope, userId: number, lessonId: number, body: string, videoSeconds: number | null): Promise<NoteRow> {
    const rows = await this.db.all<NoteRow>(sql`
      INSERT INTO lesson_notes (organization_id, user_id, lesson_id, body, video_seconds)
      VALUES (${scope.organizationId}, ${userId}, ${lessonId}, ${body}, ${videoSeconds})
      RETURNING id, lesson_id, body, video_seconds, created_at, updated_at
    `);
    return rows[0];
  }

  async update(scope: OrgScope, userId: number, noteId: number, body: string): Promise<NoteRow | null> {
    const rows = await this.db.all<NoteRow>(sql`
      UPDATE lesson_notes n SET body = ${body}, updated_at = now()
       WHERE n.id = ${noteId} AND ${orgScope('n', scope)} AND n.user_id = ${userId}
      RETURNING id, lesson_id, body, video_seconds, created_at, updated_at
    `);
    return rows[0] ?? null;
  }

  async remove(scope: OrgScope, userId: number, noteId: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      DELETE FROM lesson_notes n
       WHERE n.id = ${noteId} AND ${orgScope('n', scope)} AND n.user_id = ${userId}
      RETURNING id
    `);
    return rows.length > 0;
  }
}
