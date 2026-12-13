import { Injectable, NotFoundException } from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';

import { lessonIndexable } from '../ingest/asset-plan';
import type { ReadFacts } from '../ingest/vision/vision.types';
import { mediaCounts, readBy, readinessSummary, sourceLabel, unitWord, type ReadinessSourceFacts } from './readiness-summary';
import {
  TutorReadinessRepository,
  type ReadinessLessonRow,
  type ReadinessSourceRow,
} from './tutor-readiness.repository';

/**
 * What the AI tutor can read, per lesson and per course, in plain words for
 * the L&D admin (v2 docs/ai-tutor/02 §9). Read-only; content scope.
 */
@Injectable()
export class TutorReadinessService {
  constructor(private readonly repository: TutorReadinessRepository) {}

  private facts(r: ReadinessSourceRow): ReadinessSourceFacts {
    return {
      assetRef: r.asset_ref,
      contentType: r.content_type,
      status: r.status,
      chunkCount: Number(r.chunk_count),
      quarantinedBlocks: Number(r.quarantined_blocks),
      suspiciousBlocks: Number(r.suspicious_blocks),
      pages: Number(r.pages),
      sections: Number(r.sections),
      seconds: Number(r.seconds),
      units: Number(r.units ?? 0),
      unitKind: r.unit_kind ?? null,
      pictures: Number(r.pictures ?? 0),
      readFacts: (r.read_facts as ReadFacts | null) ?? null,
      documentName: r.document_name,
      fileName: r.file_name,
      resourceTitle: r.resource_title,
      resourceSource: r.resource_source,
    };
  }

  private shapeSources(rows: ReadinessSourceRow[]) {
    return rows.map((r) => {
      const f = this.facts(r);
      return {
        asset_ref: r.asset_ref,
        content_type: r.content_type,
        label: sourceLabel(f),
        status: r.status,
        status_reason: r.status_reason,
        chunk_count: f.chunkCount,
        // What the admin counts in: pages of a document, minutes of a video,
        // sections of an article. Null when there is nothing readable.
        ...readableAmount({ ...f, units: f.units ?? 0, pictures: f.pictures ?? 0 }),
        quarantined_blocks: f.quarantinedBlocks,
        suspicious_blocks: f.suspiciousBlocks,
        // Read by the vision model / transcribed, and still unread (with why).
        ...mediaCounts(f.readFacts),
        read_by: readBy(f),
        vision_count: f.readFacts?.vision ?? 0,
        indexed_at: r.indexed_at,
      };
    });
  }

  private lessonSummary(lesson: ReadinessLessonRow, rows: ReadinessSourceRow[]): string {
    if (['quiz', 'session'].includes(lesson.content_type)) {
      return 'Quizzes and live sessions are never given to the tutor.';
    }
    if (!lessonIndexable({ isActive: Number(lesson.is_active), moduleId: lesson.module_id, contentType: lesson.content_type })) {
      return "Learners can't open this lesson (it is hidden or not in a module), so the tutor doesn't read it.";
    }
    return readinessSummary(rows.map((r) => this.facts(r)));
  }

  async lesson(scope: OrgScope, lessonId: number) {
    const lesson = await this.repository.lesson(scope, lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');
    const rows = await this.repository.sourcesOfLessons(scope, [lesson.id]);
    return {
      lesson_id: Number(lesson.id),
      sources: this.shapeSources(rows),
      summary: this.lessonSummary(lesson, rows),
    };
  }

  async course(scope: OrgScope, courseId: number) {
    const course = await this.repository.course(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    const [lessons, files, enabled] = await Promise.all([
      this.repository.lessonsOfCourse(scope, course.id),
      this.repository.courseFileSources(scope, course.id),
      this.repository.tutorEnabled(scope.organizationId),
    ]);
    const rows = await this.repository.sourcesOfLessons(scope, lessons.map((l) => Number(l.id)));
    const byLesson = new Map<number, ReadinessSourceRow[]>();
    for (const r of rows) {
      const list = byLesson.get(Number(r.lesson_id)) ?? [];
      list.push(r);
      byLesson.set(Number(r.lesson_id), list);
    }
    const all = [...rows, ...files].map((r) => this.facts(r));
    return {
      course_id: Number(course.id),
      tutor_enabled: enabled,
      summary: readinessSummary(all, 'this course'),
      lessons: lessons.map((l) => {
        const own = byLesson.get(Number(l.id)) ?? [];
        return {
          lesson_id: Number(l.id),
          title: l.title,
          module_title: l.module_title,
          content_type: l.content_type,
          sources: this.shapeSources(own),
          summary: this.lessonSummary(l, own),
        };
      }),
      course_files: {
        sources: this.shapeSources(files),
        summary: files.length ? readinessSummary(files.map((r) => this.facts(r)), "this course's files") : null,
      },
    };
  }
}

/** "12 pages", "8 minutes", "5 sections" for the admin card (doc 03 readiness). */
export function readableAmount(f: { pages: number; seconds: number; sections: number; chunkCount: number; units?: number; unitKind?: string | null; pictures?: number }): {
  readable_count: number | null;
  readable_unit: string | null;
} {
  const plural = (n: number, one: string) => (n === 1 ? one : `${one}s`);
  if (f.pages > 0) return { readable_count: f.pages, readable_unit: plural(f.pages, 'page') };
  if (f.units && f.units > 0) return { readable_count: f.units, readable_unit: plural(f.units, unitWord(f.unitKind)) };
  if (f.seconds > 0) {
    const m = Math.max(1, Math.round(f.seconds / 60));
    return { readable_count: m, readable_unit: plural(m, 'minute') };
  }
  if (f.sections > 0) return { readable_count: f.sections, readable_unit: plural(f.sections, 'section') };
  if (f.pictures && f.pictures > 0) return { readable_count: f.pictures, readable_unit: plural(f.pictures, 'picture') };
  if (f.chunkCount > 0) return { readable_count: f.chunkCount, readable_unit: plural(f.chunkCount, 'part') };
  return { readable_count: null, readable_unit: null };
}
