import { Injectable, NotFoundException } from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';

import { LessonNotesRepository, type CourseNoteRow, type NoteRow } from './lesson-notes.repository';

const shape = (n: NoteRow) => ({
  id: Number(n.id),
  lesson_id: Number(n.lesson_id),
  body: n.body,
  video_seconds: n.video_seconds === null || n.video_seconds === undefined ? null : Number(n.video_seconds),
  created_at: n.created_at,
  updated_at: n.updated_at,
});

/**
 * A learner's private notes on lessons (0128). Whose notes they are comes
 * from the token only; no route takes a user id and no admin route reads
 * them. A note can only be written on a lesson of a course assigned to the
 * learner; a note on someone else's lesson, or someone else's note, is 404.
 */
@Injectable()
export class LessonNotesService {
  constructor(private readonly repository: LessonNotesRepository) {}

  private async assertLesson(scope: OrgScope, userId: number, lessonId: number) {
    const courseId = await this.repository.lessonCourseFor(scope, userId, lessonId);
    if (courseId === null) throw new NotFoundException('Lesson not found');
    return courseId;
  }

  async list(scope: OrgScope, userId: number, lessonId: number) {
    await this.assertLesson(scope, userId, lessonId);
    const rows = await this.repository.listForLesson(scope, userId, lessonId);
    return { notes: rows.map(shape) };
  }

  async create(scope: OrgScope, userId: number, lessonId: number, body: string, videoSeconds: number | null) {
    await this.assertLesson(scope, userId, lessonId);
    const row = await this.repository.create(scope, userId, lessonId, body, videoSeconds ?? null);
    return { note: shape(row) };
  }

  async update(scope: OrgScope, userId: number, noteId: number, body: string) {
    const row = await this.repository.update(scope, userId, noteId, body);
    if (!row) throw new NotFoundException('Note not found');
    return { note: shape(row) };
  }

  async remove(scope: OrgScope, userId: number, noteId: number): Promise<void> {
    if (!(await this.repository.remove(scope, userId, noteId))) {
      throw new NotFoundException('Note not found');
    }
  }

  /** Every note in one course, in lesson order: "Download my notes". */
  async forCourse(scope: OrgScope, userId: number, courseId: number) {
    const course = await this.repository.assignedCourse(scope, userId, courseId);
    if (!course) throw new NotFoundException('Course not found');
    const rows: CourseNoteRow[] = await this.repository.listForCourse(scope, userId, courseId);
    return {
      course: { id: Number(course.id), name: course.name },
      notes: rows.map((n) => ({
        ...shape(n),
        lesson_title: n.lesson_title,
        lesson_order: Number(n.lesson_order),
      })),
    };
  }
}
