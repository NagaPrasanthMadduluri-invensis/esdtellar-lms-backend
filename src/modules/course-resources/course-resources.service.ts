import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { OrgScope } from '@/database/org-scope';
import type { CreateResourceDto } from '@/modules/courses/dto/course.dto';
import { JourneyGateService } from '@/modules/journeys/journey-gate.service';
import { MediaService } from '@/modules/media/media.service';
import { R2StorageService } from '@/modules/media/storage/r2-storage.service';
import { TutorIngestQueue } from '@/modules/ai-tutor/ingest/tutor-ingest.queue';

import { CourseResourcesRepository, type CourseResourceSqlRow } from './course-resources.repository';

/**
 * Course-wide files (0110, `specs/course-resources.md`).
 *
 * The same rules as a lesson's supporting resources
 * (`CoursesService.createResource` / `removeResource`,
 * `MediaService.learnerResourceUrl`), attached to the course instead:
 *
 *  - an upload's key must come from the document presign and exist in
 *    storage (`verifyUploadedDocument`) before the row is written;
 *  - a link needs a URL; the type defaults from the mime type;
 *  - reference material: no duration, never reaches learning hours or
 *    completion;
 *  - the row goes first on delete, then the object (best effort, §8.4).
 */
@Injectable()
export class CourseResourcesService {
  constructor(
    private readonly repository: CourseResourcesRepository,
    private readonly media: MediaService,
    private readonly storage: R2StorageService,
    private readonly config: ConfigService,
    private readonly gate: JourneyGateService,
    /** AI tutor index (never throws). */
    private readonly tutorIngest: TutorIngestQueue,
  ) {}

  /** The response shape — snake_case, as `GET` lists it. Never the key. */
  private shape(row: CourseResourceSqlRow) {
    return {
      id: Number(row.id),
      course_id: Number(row.course_id),
      title: row.title,
      resource_type: row.resource_type,
      source: row.source,
      file_name: row.file_name,
      file_size_bytes: row.file_size_bytes === null ? null : Number(row.file_size_bytes),
      mime_type: row.mime_type,
      url: row.url,
      sort_order: Number(row.sort_order),
      created_at: row.created_at,
    };
  }

  /**
   * A live session's companion course and an external certification's are
   * managed elsewhere (`CoursesService.assertNotSessionTraining` /
   * `assertNotExternal`), so the course editor's Files tab cannot change them.
   */
  private assertEditable(course: {
    session_id: number | null;
    external_certification_id: number | null;
  }): void {
    if (course.session_id) {
      throw new UnprocessableEntityException(
        'This is a live session\'s training and is managed from Sessions. ' +
          'Edit or delete the session itself to change it.',
      );
    }
    if (course.external_certification_id) {
      throw new UnprocessableEntityException(
        'This is an external certification a learner submitted, not a ' +
          'course in your library. Manage it from Certificates.',
      );
    }
  }

  async list(scope: OrgScope, courseId: number) {
    const course = await this.repository.findCourse(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    const rows = await this.repository.list(scope, courseId);
    return { resources: rows.map((r) => this.shape(r)) };
  }

  async create(scope: OrgScope, courseId: number, dto: CreateResourceDto) {
    const course = await this.repository.findCourse(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    if (Number(course.organization_id) !== scope.organizationId) {
      throw new UnprocessableEntityException(
        'This course is published by the platform administrator and cannot be edited here.',
      );
    }
    this.assertEditable(course);

    const isUpload = dto.source === 'upload';
    if (isUpload && !dto.file_key) {
      throw new UnprocessableEntityException('An uploaded resource needs its uploaded file.');
    }
    if (!isUpload && !dto.url) {
      throw new UnprocessableEntityException('A linked resource needs a URL.');
    }

    const verified = isUpload
      ? await this.media.verifyUploadedDocument(dto.file_key as string)
      : null;

    const created = await this.repository.create({
      organizationId: scope.organizationId,
      courseId,
      title: dto.title,
      resourceType:
        dto.resource_type ??
        (isUpload ? this.media.resourceTypeForMime(dto.mime_type) : 'link'),
      source: dto.source,
      fileKey: isUpload ? (dto.file_key as string) : null,
      fileName: isUpload ? (dto.file_name ?? null) : null,
      fileSizeBytes: verified?.sizeBytes ?? null,
      mimeType: isUpload ? (dto.mime_type ?? verified?.contentType ?? null) : null,
      url: isUpload ? null : (dto.url as string),
      sortOrder: dto.sort_order ?? (await this.repository.nextSortOrder(scope, courseId)),
    });
    await this.tutorIngest.enqueueCourseResource(created.id, 'course file added');

    return {
      resource: this.shape({
        id: created.id,
        course_id: created.courseId,
        title: created.title,
        resource_type: created.resourceType,
        source: created.source,
        file_name: created.fileName,
        file_size_bytes: created.fileSizeBytes,
        mime_type: created.mimeType,
        url: created.url,
        sort_order: created.sortOrder,
        created_at: created.createdAt,
      }),
    };
  }

  async remove(scope: OrgScope, resourceId: number) {
    const resource = await this.repository.findOwned(scope, resourceId);
    if (!resource) throw new NotFoundException('Resource not found');
    this.assertEditable(resource);

    await this.repository.delete(scope, resourceId);
    await this.tutorIngest.removeCourseResource(resourceId);
    // After the row, so nothing can leave a live row pointing at a dead object.
    await this.media.discardObject(resource.file_key);

    return { message: 'Resource deleted' };
  }

  /** A link signed per click; a linked resource is just its URL. */
  private async linkFor(resource: {
    title: string;
    source: string;
    file_key: string | null;
    file_name: string | null;
    mime_type: string | null;
    url: string | null;
  }) {
    if (resource.source === 'link') {
      return { url: resource.url, expiresIn: 0, title: resource.title };
    }
    if (!resource.file_key) throw new NotFoundException('Resource file is missing.');
    const ttl = this.config.get<number>('media.videoUrlTtlSeconds') ?? 900;
    return {
      url: await this.storage.presignDownload(resource.file_key, ttl),
      expiresIn: ttl,
      title: resource.title,
      fileName: resource.file_name,
      mimeType: resource.mime_type,
    };
  }

  /** The Admin's link (Files tab, course preview): content scope only. */
  async adminUrl(scope: OrgScope, resourceId: number) {
    const resource = await this.repository.findForAdmin(scope, resourceId);
    if (!resource) throw new NotFoundException('Resource not found');
    return this.linkFor(resource);
  }

  /**
   * The learner's link: only on a published course they are enrolled on
   * (403 otherwise; 404 when it is not in their org's reach), and only once
   * a learning path's sequence has opened the course — the gate holds back
   * content, not just pages, exactly as for a lesson's resources.
   */
  async learnerUrl(scope: OrgScope, resourceId: number, userId: number) {
    const resource = await this.repository.findForLearner(scope, resourceId, userId);
    if (!resource) throw new NotFoundException('Resource not found');
    if (!Number(resource.assigned)) {
      throw new ForbiddenException('You are not enrolled in this course.');
    }
    await this.gate.assertUnlocked(scope, userId, Number(resource.course_id));
    return this.linkFor(resource);
  }
}
