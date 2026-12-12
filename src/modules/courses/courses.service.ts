import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import {
  type AvailabilityRefusal,
  availabilityError,
  seatRefusal,
  seatsLeft,
  windowRefusal,
  windowState,
} from '@/common/course-availability';
import { localDay } from '@/tz';

import type { OrgScope } from '@/database/org-scope';
import { ScormService } from '../scorm/scorm.service';
import { ActivityService } from '@/modules/activity/activity.service';
import { COMPLIANCE_CATEGORY, isMandatory } from '@/common/course-taxonomy';
import {
  contentTypeOf,
  durationRequiredFor,
  isDocumentLike,
} from '@/common/lesson-content';
import { hasLessonBody, sanitizeLessonHtml } from '@/common/lesson-html';
import {
  CompletionRuleError,
  normaliseCompletionRule,
  ruleAssessmentIds,
  type CompletionRule,
} from '@/common/completion-rule';
import { effectiveCompletionMethod, resolveCompletionSettings } from '@/common/lesson-completion';

/** Below this, a course with enrolments is flagged as needing attention. */
const LOW_COMPLETION_PCT = 40;
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import { MediaService } from '@/modules/media/media.service';
import { TutorIngestQueue } from '@/modules/ai-tutor/ingest/tutor-ingest.queue';

import { CoursesRepository } from './courses.repository';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { actorLabel } from '@/common/notifications';
import type {
  ApproveEnrolmentRequestDto,
  RejectEnrolmentRequestDto,
  BulkCourseActionDto,
  CourseDto,
  BulkAssignmentDto,
  CreateAssignmentDto,
  CreateLessonDto,
  CreateResourceDto,
  ModuleDto,
  UpdateLessonDto,
} from './dto/course.dto';

/**
 * Document-likeness and the duration rule now live in
 * `common/lesson-content.ts`, beside the rest of the type catalogue — the
 * local copy predated it and had drifted (it knew `doc`/`xls` but not `word`
 * or `image`, so an image lesson was not required to declare a duration and
 * was silently worth zero learning hours).
 */

@Injectable()
export class CoursesService {
  constructor(
    private readonly repository: CoursesRepository,
    private readonly media: MediaService,
    private readonly scorm: ScormService,
    /** Best-effort (§8.4) — never wrapped, `record` cannot throw. */
    private readonly activity: ActivityService,
    /** Best-effort (§8.4) — `notify` cannot throw. */
    private readonly notifications: NotificationsService,
    /**
     * AI tutor index (v2 docs/ai-tutor/02 §1). Never throws; awaited so a
     * deactivated/moved lesson's chunks are gone before the response.
     */
    private readonly tutorIngest: TutorIngestQueue,
  ) {}

  /* ── Lesson content rules ── */

  /**
   * What a lesson must carry to be saveable.
   *
   * Two rules, both of which used to be enforced only in the browser — so an
   * admin could save a document lesson with no document, or one with no
   * duration, and the gap only surfaced later as a learner staring at an empty
   * page or a course whose hours did not add up.
   *
   * **Content.** A document lesson needs an uploaded file OR an external link
   * — the two options are equivalent, but one of them has to be there. SCORM
   * needs a package.
   *
   * **Duration.** Required for documents and SCORM, and only for those:
   *
   *   - A document has no runtime to read, so the number can only come from the
   *     admin. It is also the number learning hours credits on completion
   *     (§10.4), so leaving it null would silently make the lesson worth zero.
   *   - SCORM is auto-filled from the manifest's typicalLearningTime when the
   *     package declares one; when it does not, the admin has to supply it, and
   *     this is what makes that non-optional.
   *   - Video is exempt on purpose: the length is read from the file after the
   *     row exists (the key is namespaced by lesson id), so at create time a
   *     perfectly valid video lesson has no duration yet. For a video given as
   *     a URL there is nothing to read either, and a wrong required-field error
   *     would be worse than an absent stated length — the hours come from
   *     measured watch time regardless.
   */
  /**
   * The one place both lesson rules live, run on create and on update against
   * the MERGED state, so a partial edit cannot leave a lesson invalid (§10.8).
   *
   * Driven by `common/lesson-content.ts` rather than a chain of `if`s here:
   * each type declares whether it can be uploaded and whether it must state a
   * duration, so adding a type is one entry there and no change in this file.
   */
  private assertLessonContent(lesson: {
    contentType: string;
    contentUrl: string | null;
    documentKey: string | null;
    videoKey?: string | null;
    scormPackageId: number | null;
    durationMinutes: number | null;
    bodyHtml?: string | null;
  }): void {
    const { contentType, contentUrl, documentKey, durationMinutes } = lesson;
    const type = contentTypeOf(contentType);

    if (contentType === 'scorm') {
      if (!lesson.scormPackageId) {
        throw new UnprocessableEntityException(
          'A SCORM lesson needs an uploaded package.',
        );
      }
    } else if (contentType === 'link') {
      // Link-only: there is nothing to upload, so a URL is the whole content.
      if (!contentUrl) {
        throw new UnprocessableEntityException(
          'Enter the URL this lesson links to.',
        );
      }
    } else if (contentType === 'text') {
      // Checked on the SANITISED body: a body that was all <script> is empty.
      if (!hasLessonBody(lesson.bodyHtml)) {
        throw new UnprocessableEntityException(
          'Write the text of this lesson.',
        );
      }
    } else if (contentType === 'video') {
      if (!lesson.videoKey && !contentUrl) {
        throw new UnprocessableEntityException(
          'Upload a video or provide a link to one.',
        );
      }
    } else if (isDocumentLike(contentType)) {
      if (!documentKey && !contentUrl) {
        throw new UnprocessableEntityException(
          `Upload ${type ? `a ${type.label.toLowerCase()}` : 'a file'} or provide a link to one.`,
        );
      }
    }

    // Duration. Everything except video must declare one: nothing else has a
    // runtime to measure, and a null is worth zero learning hours (§10.4),
    // which is a lesson that silently pays nothing.
    if (durationRequiredFor(contentType) && !(Number(durationMinutes) > 0)) {
      throw new UnprocessableEntityException(
        contentType === 'scorm'
          ? 'This package does not declare how long it takes, so enter the ' +
            'duration in minutes.'
          : 'Enter how long this lesson takes, in minutes. It has no runtime ' +
            'to measure, and this is the time it contributes to learning hours.',
      );
    }
  }


  /**
   * The completion method + threshold to store (0107), checked against the
   * lesson's MERGED type so a type change cannot leave an impossible method.
   */
  private completionSettings(
    contentType: string,
    method: string | null,
    threshold: number | null,
  ) {
    try {
      return resolveCompletionSettings(contentType, method, threshold);
    } catch (error) {
      throw new UnprocessableEntityException((error as Error).message);
    }
  }

  /* ── Lesson resources ───────────────────────────────────────────────────
     Supporting material alongside a lesson's primary content: the slide deck
     for a live session, a handout beside a video, a link to a spec.

     Deliberately without a duration. A resource is reference material, not
     something to complete, so it never reaches learning hours — which keeps
     exactly one number per lesson counting, the point of §10.4.
  ────────────────────────────────────────────────────────────────────────── */

  async listResources(scope: OrgScope, lessonId: number) {
    const lesson = await this.repository.findLessonById(scope, lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');
    return { resources: await this.repository.listResources(scope, lessonId) };
  }

  async createResource(scope: OrgScope, lessonId: number, dto: CreateResourceDto) {
    const lesson = await this.repository.findLessonById(scope, lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');

    const isUpload = dto.source === 'upload';

    // `source` says which half of the row is live, so the other half must
    // actually be there. A row with neither points at nothing.
    if (isUpload && !dto.file_key) {
      throw new UnprocessableEntityException(
        'An uploaded resource needs its uploaded file.',
      );
    }
    if (!isUpload && !dto.url) {
      throw new UnprocessableEntityException('A linked resource needs a URL.');
    }

    const verified = isUpload
      ? await this.media.verifyUploadedDocument(dto.file_key as string)
      : null;

    // Content: the owning lesson's org, which is `scope` here.
    const resource = await this.repository.createResource({
      organizationId: scope.organizationId,
      lessonId,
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
      sortOrder:
        dto.sort_order ??
        (await this.repository.nextResourceSortOrder(scope, lessonId)),
    });

    await this.tutorIngest.enqueueLesson(lessonId, 'resource added');
    return { resource };
  }

  async removeResource(scope: OrgScope, resourceId: number) {
    const resource = await this.repository.findResourceById(scope, resourceId);
    if (!resource) throw new NotFoundException('Resource not found');

    this.assertNotSessionTraining(
      await this.repository.findSessionIdForLesson(scope, resource.lessonId),
    );

    await this.repository.deleteResource(scope, resourceId);
    await this.tutorIngest.removeResource(resourceId);
    // After the row, so nothing can leave a live row pointing at a dead object.
    await this.media.discardObject(resource.fileKey);

    return { message: 'Resource deleted' };
  }

  /* ── Session trainings ── */

  /**
   * A live session's companion course is generated from the session and kept in
   * step with it, so the course editor must not be a second way to change it.
   *
   * Renaming or deactivating it here would be silently overwritten the next
   * time the session is saved; deleting it, or its module or lesson, would
   * leave the session with a roster and nothing to credit. Adding a second
   * lesson is just as bad: marking the session completed would then leave the
   * training short of 100%, and the completion metrics would disagree with the
   * session for good. All of it is managed from Sessions instead.
   */
  /**
   * Refuses a write to platform-owned (global) content with 422.
   *
   * Reads are widened to `IN (org, platform)` so an org admin can SEE and
   * assign a global course — but editing one would be overwritten by the
   * platform admin and would change what every other organization sees. Same
   * shape as the session-training refusal below, and deliberately 422 rather
   * than 404: the item is legitimately visible, so pretending it does not
   * exist would be more confusing than saying it is not yours to edit
   * (spec §3.4).
   */
  private assertNotGlobalContent(
    scope: OrgScope,
    organizationId: number,
    what = 'content',
  ): void {
    if (organizationId !== scope.organizationId) {
      throw new UnprocessableEntityException(
        `This ${what} is published by the platform administrator and cannot be edited here.`,
      );
    }
  }

  /**
   * A course that can take a new assignment: it exists in this org's content
   * scope (404 otherwise, §5.3) and is not archived (CONTEXT.md "Archived":
   * an archived item can't be assigned again). People already on it keep
   * their assignment; only NEW assignments are refused.
   */
  private assertAssignable(
    course: { archivedAt?: string | Date | null } | null,
  ): void {
    if (!course) throw new NotFoundException('Course not found');
    if (course.archivedAt) {
      throw new UnprocessableEntityException(
        'This course is archived. Restore it before assigning it.',
      );
    }
  }

  private assertNotSessionTraining(sessionId: number | null): void {
    if (sessionId) {
      throw new UnprocessableEntityException(
        'This is a live session\'s training and is managed from Sessions. ' +
          'Edit or delete the session itself to change it.',
      );
    }
  }

  /**
   * The same refusal for an approved EXTERNAL certification's companion
   * course (0036).
   *
   * It is not a library entry — it is one learner's record of training done
   * elsewhere, and renaming it, publishing it or deleting its single lesson
   * would leave a completion pointing at something that no longer describes
   * what they did. The certification itself is the thing to act on.
   */
  private assertNotExternalCertification(
    externalCertificationId: number | null | undefined,
  ): void {
    if (externalCertificationId) {
      throw new UnprocessableEntityException(
        'This is an external certification a learner submitted, not a ' +
          'course in your library. Manage it from Certificates.',
      );
    }
  }

  /* ── Courses ── */

  /**
   * The Course Library list, plus the KPI tiles above it.
   *
   * `archived: true` swaps to the archive; the two are never mixed (see
   * `listWithStats`). The stats are reduced from the rows already fetched
   * rather than counted again in SQL, so the tiles and the grid beneath them
   * cannot disagree — the same reason the Manage Users tiles work that way.
   */
  async list(scope: OrgScope, archived = false) {
    const [rawRows, archivedCount] = await Promise.all([
      this.repository.listWithStats(scope, archived) as Promise<
        Record<string, unknown>[]
      >,
      this.repository.archivedCount(scope),
    ]);

    const courses = rawRows.map((row) => {
      const enrolled = Number(row.enrollments_count);
      const completedEnrollments = Number(row.completed_enrollments);
      const lessonsCount = Number(row.lessons_count);
      const completionPct =
        enrolled > 0 && lessonsCount > 0
          ? Math.round((completedEnrollments / enrolled) * 100)
          : 0;

      return {
        ...row,
        // Restated as numbers rather than left to the spread: `row` is
        // Record<string, unknown>, so anything read off it downstream is
        // `unknown` and every reduce below would need a cast.
        enrollments_count: enrolled,
        lessons_count: lessonsCount,
        assessments_count: Number(row.assessments_count ?? 0),
        is_active: Number(row.is_active) === 1,
        // Availability (0112): the raw columns ride on `c.*`; the flag is a
        // boolean here as on the single-course read.
        enrolment_requires_approval: Number(row.enrolment_requires_approval ?? 0) === 1,
        pending_requests_count: Number(row.pending_requests_count ?? 0),
        is_mandatory: Number(row.is_mandatory ?? 0) === 1,
        mandatory: isMandatory({
          isMandatory: Number(row.is_mandatory ?? 0),
          category: (row.category as string | null) ?? null,
        }),
        avg_score:
          row.avg_score !== null && row.avg_score !== undefined
            ? Math.round(Number(row.avg_score))
            : null,
        completion_pct: completionPct,
        // Completed / in progress / not started, for the card's segmented bar.
        // Derived here rather than in the browser so the three always sum to
        // the enrolment count the card prints beside them.
        completed_count: completedEnrollments,
        in_progress_count: Number(row.in_progress_enrollments ?? 0),
        not_started_count: Math.max(
          0,
          enrolled - completedEnrollments - Number(row.in_progress_enrollments ?? 0),
        ),
        /**
         * Worth an admin's attention: nothing to assess, or nobody finishing.
         *
         * A COUNT of these is the reference's "Red Flags" tile. It is a
         * prompt, not a verdict — a course published yesterday is legitimately
         * at 0%, which is why the tile is labelled "need attention" rather
         * than something accusatory.
         */
        needs_attention:
          Number(row.assessments_count) === 0 ||
          (enrolled > 0 && completionPct < LOW_COMPLETION_PCT),
      };
    });

    const scored = courses.filter((c) => (c.avg_score ?? 0) > 0);

    return {
      courses,
      archived_count: archivedCount,
      stats: {
        total: courses.length,
        published: courses.filter((c) => c.is_active).length,
        draft: courses.filter((c) => !c.is_active).length,
        enrolled: courses.reduce((a, c) => a + c.enrollments_count, 0),
        avg_completion: courses.length
          ? Math.round(
              courses.reduce((a, c) => a + c.completion_pct, 0) / courses.length,
            )
          : 0,
        avg_score: scored.length
          ? Math.round(
              scored.reduce((a, c) => a + (c.avg_score ?? 0), 0) / scored.length,
            )
          : 0,
        mandatory: courses.filter((c) => c.mandatory).length,
        needs_attention: courses.filter((c) => c.needs_attention).length,
      },
    };
  }

  /**
   * Archive, restore, publish or unpublish any number of courses at once.
   *
   * One statement per action rather than a loop of single updates (§7.1), and
   * the repository's predicates are what refuse a session training or another
   * tenant's course — so a request naming twenty ids of which three are not
   * the caller's simply affects seventeen, and says so.
   */
  async bulk(scope: OrgScope, dto: BulkCourseActionDto, actor?: AuthenticatedUser) {
    const ids = dto.course_ids;
    const affected =
      dto.action === 'archive'
        ? await this.repository.setArchived(scope, ids, true)
        : dto.action === 'restore'
          ? await this.repository.setArchived(scope, ids, false)
          : await this.repository.setPublished(scope, ids, dto.action === 'publish');

    await this.activity.record(scope, {
      type: dto.action === 'publish' ? 'course_published' : 'course_updated',
      title:
        dto.action === 'archive' ? 'Courses archived'
        : dto.action === 'restore' ? 'Courses restored'
        : dto.action === 'publish' ? 'Courses published'
        : 'Courses unpublished',
      detail: `${affected} course${affected === 1 ? '' : 's'}`,
      actor: actor ?? null,
      subjectType: 'course',
      subjectId: ids.length === 1 ? ids[0] : null,
    });

    return { action: dto.action, affected, requested: ids.length };
  }

  /**
   * One course, in the same vocabulary the list uses.
   *
   * The list is raw SQL and speaks `thumbnail_url` / `is_active`; `findById`
   * is a Drizzle select and speaks `thumbnailUrl` / `isActive`. Handing the
   * second straight to the client made `/admin/courses/:id` a different shape
   * from `/admin/courses`, and the page reading it saw `undefined` for every
   * field it named the list's way — a published course rendered as a draft,
   * and its edit dialog then SAVED that back, so renaming a course quietly
   * unpublished it. Shaping here is also what §3.1 asks for: a controller
   * never sees a database row.
   */
  private shape(course: {
    id: number;
    organizationId: number;
    name: string;
    description: string | null;
    thumbnailUrl: string | null;
    isActive: number;
    sessionId: number | null;
    category?: string | null;
    isMandatory?: number | null;
    expiryMonths?: number | null;
    tags?: string | null;
    feedbackEnabled?: number | null;
    feedbackTemplateId?: number | null;
    selfEnrol?: number | null;
    archivedAt?: string | null;
    publicId?: string | null;
    certificateEnabled?: number | null;
    learningObjectives?: unknown;
    completionRule?: unknown;
    availableFrom?: string | null;
    availableUntil?: string | null;
    enrolmentRequiresApproval?: number | null;
    seatLimit?: number | null;
    createdAt: unknown;
    updatedAt: unknown;
  }) {
    return {
      id: course.id,
      // The UUID the UI routes by (/admin/courses/<uuid>, 0046). The list
      // always carried it; create, read and update now do too, so "Add
      // course" can navigate straight to the new course without a list call.
      public_id: course.publicId ?? null,
      organization_id: course.organizationId,
      name: course.name,
      description: course.description,
      thumbnail_url: course.thumbnailUrl,
      is_active: Number(course.isActive) === 1,
      session_id: course.sessionId,
      category: course.category ?? null,
      // The STORED flag, so an edit dialog round-trips what the admin ticked.
      is_mandatory: Number(course.isMandatory ?? 0) === 1,
      // The DERIVED one, which is what a card ribbon or a count should read:
      // compliance is mandatory whether or not the box was ticked.
      mandatory: isMandatory({
        isMandatory: course.isMandatory ?? 0,
        category: course.category ?? null,
      }),
      expiry_months: course.expiryMonths ?? null,
      tags: course.tags ?? null,
      // Feedback (0034). `feedback_template_id` null means "follow the
      // category" — which template that actually resolves to is answered by
      // GET /admin/surveys/courses/:id, never recomputed here, so the course
      // form and the learner's page cannot disagree about it.
      feedback_enabled: Number(course.feedbackEnabled ?? 1) === 1,
      feedback_template_id: course.feedbackTemplateId ?? null,
      // Self-enrolment (0035). Defaults to off, so a course nobody has opened
      // reads as closed rather than as unset.
      self_enrol: Number(course.selfEnrol ?? 0) === 1,
      // 0105. On unless switched off, as every course was before the flag.
      certificate_enabled: Number(course.certificateEnabled ?? 1) === 1,
      learning_objectives: Array.isArray(course.learningObjectives)
        ? (course.learningObjectives as string[])
        : [],
      // 0108. Null = the default rule (every lesson, every active assessment).
      completion_rule: course.completionRule ?? null,
      // Availability (0112). The window is enrolment-only; see the spec.
      available_from: course.availableFrom ?? null,
      available_until: course.availableUntil ?? null,
      enrolment_requires_approval: Number(course.enrolmentRequiresApproval ?? 0) === 1,
      seat_limit: course.seatLimit ?? null,
      archived_at: course.archivedAt ?? null,
      created_at: course.createdAt,
      updated_at: course.updatedAt,
    };
  }

  async get(scope: OrgScope, courseId: number) {
    const course = await this.repository.findById(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    const [enrolled, pending] = await Promise.all([
      this.repository.enrolledCount(scope, courseId),
      this.repository.pendingRequestCount(scope, courseId),
    ]);
    return {
      course: {
        ...this.shape(course),
        enrolled_count: enrolled,
        // Availability (0112), derived here so the builder never recomputes
        // "open" or "seats left" with a second definition.
        availability: windowState(course, localDay()),
        seats_taken: enrolled,
        seats_left: seatsLeft(course.seatLimit, enrolled),
        pending_requests_count: pending,
      },
    };
  }

  /**
   * Validates a completion rule (0108) for this course: its shape, and that
   * every assessment it names belongs to the course. 422 otherwise.
   */
  private async assertCompletionRule(
    courseId: number | null,
    input: unknown,
  ): Promise<CompletionRule | null> {
    let rule: CompletionRule | null;
    try {
      rule = normaliseCompletionRule(input);
    } catch (error) {
      if (error instanceof CompletionRuleError) {
        throw new UnprocessableEntityException(error.message);
      }
      throw error;
    }
    const named = ruleAssessmentIds(rule);
    if (named.length > 0) {
      const own = new Set(
        courseId === null ? [] : await this.repository.courseAssessmentIds(courseId),
      );
      const foreign = named.filter((id) => !own.has(id));
      if (foreign.length > 0) {
        throw new UnprocessableEntityException(
          `completion_rule names an assessment that is not part of this course: ${foreign.join(', ')}`,
        );
      }
    }
    return rule;
  }

  /**
   * The four availability fields as they will be stored (0112): omitted
   * keeps the stored value (or the default on create), null clears. 422 for
   * a window that ends before it starts.
   */
  private assertAvailability(
    dto: CourseDto,
    existing: {
      availableFrom: string | null;
      availableUntil: string | null;
      enrolmentRequiresApproval: number;
      seatLimit: number | null;
    } | null,
  ) {
    const next = {
      availableFrom:
        dto.available_from === undefined ? (existing?.availableFrom ?? null) : dto.available_from,
      availableUntil:
        dto.available_until === undefined ? (existing?.availableUntil ?? null) : dto.available_until,
      enrolmentRequiresApproval:
        dto.enrolment_requires_approval === undefined
          ? Number(existing?.enrolmentRequiresApproval ?? 0) === 1
          : dto.enrolment_requires_approval,
      seatLimit: dto.seat_limit === undefined ? (existing?.seatLimit ?? null) : dto.seat_limit,
    };
    const error = availabilityError(next);
    if (error) throw new UnprocessableEntityException(error);
    return next;
  }

  /** The 409 every enrolment path answers with: `{ message, code }`. */
  private refuse(refusal: AvailabilityRefusal): never {
    throw new ConflictException({ message: refusal.message, code: refusal.code });
  }

  /** Content: takes the OWNER's org — `scope.organizationId` for the admin creating it. */
  async create(scope: OrgScope, dto: CourseDto, actor?: AuthenticatedUser) {
    // A new course has no assessments yet, so a rule can only shape lessons.
    const completionRule = await this.assertCompletionRule(null, dto.completion_rule ?? null);
    const availability = this.assertAvailability(dto, null);
    const course = await this.repository.createCourse({
      ...availability,
      organizationId: scope.organizationId,
      name: dto.name,
      description: dto.description ?? null,
      thumbnailUrl: dto.thumbnail_url
        ? this.media.assertCourseThumbnail(dto.thumbnail_url)
        : null,
      // `is_active` is optional, and `Boolean(undefined)` is false — so a
      // course created without the flag used to be born hidden, contradicting
      // the column's own DEFAULT 1. Omitted now means active.
      isActive: dto.is_active ?? true,
      category: dto.category ?? null,
      isMandatory: dto.is_mandatory ?? false,
      // A renewal cadence outside Compliance is meaningless, so it is dropped
      // rather than stored — otherwise a course could be filed under
      // Technical and still print "Renews every 12 mo" on its card.
      expiryMonths: dto.category === COMPLIANCE_CATEGORY ? (dto.expiry_months ?? null) : null,
      tags: dto.tags ?? null,
      // Feedback is ON by default, matching the column's own DEFAULT 1, and
      // follows the category unless the admin picked a template.
      feedbackEnabled: dto.feedback_enabled ?? true,
      feedbackTemplateId: dto.feedback_template_id ?? null,
      // Closed unless the admin says otherwise, matching the column default.
      selfEnrol: dto.self_enrol ?? false,
      certificateEnabled: dto.certificate_enabled ?? true,
      learningObjectives: dto.learning_objectives ?? [],
      completionRule: completionRule as Record<string, unknown> | null,
    });

    await this.activity.record(scope, {
      type: dto.is_active === false ? 'course_created' : 'course_published',
      detail: `${dto.is_active === false ? 'Created' : 'Published'} "${dto.name}"`,
      actor: actor ?? null,
      subjectType: 'course',
      subjectId: course.id,
    });

    // Tell the learners who can now act on it. Best-effort (§8.4) — a bell
    // that did not ring must never fail a course create.
    if (this.isListedInCatalogue(course)) {
      void this.announceOpenCourse(scope, course);
    }

    return { course: this.shape(course) };
  }

  /**
   * A learner adds an open course to their own learning (0035).
   *
   * Writes the ordinary `user_course_assignments` row — the same row an admin
   * assignment writes — so My Courses, progress, learning hours, the
   * leaderboard and certificates all pick it up through definitions that
   * already work. Nothing here teaches any of them about self-enrolment,
   * which is the same reasoning §10.7 gives for a session being a course.
   *
   * `assignedBy` is the learner themselves. That IS the record of how the row
   * got there (0035's header), and `createAssignment` leaves
   * `source_journey_id` NULL, so the course is open rather than gated behind
   * a journey the learner is not on (§10.11).
   *
   * Due date (owner, 2026-12-09): a Self-enrolment stores NONE. Only L&D sets
   * due dates; a course the learner picked from the catalogue has no deadline,
   * so no due-date lock and no finish-early bonus (until L&D assigns it with a
   * date). It reads "No due date" on the learner's screens.
   */
  async selfEnrol(scope: OrgScope, courseId: number, user: AuthenticatedUser) {
    const userId = user.userId;
    const course = await this.repository.findById(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');

    if (!this.isOpenToLearners(course)) {
      throw new UnprocessableEntityException(
        'This course is not open to self-enrolment. Ask your L&D team to assign it to you.',
      );
    }

    // Already theirs — by an admin's assignment, by a journey, or by a second
    // tab. Saying so beats a 409: the catalogue does not offer the button in
    // that state, and the honest answer to "add this" is that they have it.
    const existing = await this.repository.findAssignment(scope, userId, courseId);
    if (existing) return { enrolled: true, already: true, course_id: courseId };

    // Availability (0112): outside the window, a 409 the catalogue can show.
    const closed = windowRefusal(course, localDay());
    if (closed) this.refuse(closed);

    /*
     * Approval required: a pending request, not an assignment. A second press
     * returns the same request. A full course takes no requests — the
     * catalogue shows "Full", and a request that could never be approved is
     * a promise the course cannot keep. The seat is only taken on approval.
     */
    if (Number(course.enrolmentRequiresApproval ?? 0) === 1) {
      const pending = await this.repository.findPendingRequest(scope, userId, courseId);
      if (pending) {
        return {
          enrolled: false,
          already: true,
          course_id: courseId,
          request: { id: Number(pending.id), status: 'pending' as const },
        };
      }
      const full = seatRefusal(course, await this.repository.seatsTaken(scope, courseId), 1);
      if (full) this.refuse(full);
      const request = await this.repository.createRequest(scope, userId, courseId);
      if (request.created) {
        void this.notifyAccessRequested(scope, course, user);
        void this.activity.record(scope, {
          type: 'course_access_requested',
          title: `Requested access to "${course.name}"`,
          detail: 'From the Course Catalogue',
          actor: user,
          subjectType: 'course',
          subjectId: courseId,
        });
      }
      return {
        enrolled: false,
        already: !request.created,
        course_id: courseId,
        request: { id: request.id, status: 'pending' as const },
      };
    }

    const result = await this.repository.createAssignment({
      organizationId: scope.organizationId,
      userId,
      courseId,
      assignedBy: userId,
      dueDate: null,
      seatLimit: course.seatLimit,
      courseName: course.name,
    });
    if (result.refusal) this.refuse(result.refusal);

    // Both channels are best-effort (§8.4) and must not fail the enrolment.
    void this.notifySelfEnrolCourse(scope, course, user);
    // A lasting record for L&D beside the bell notice (2026-12-01).
    void this.activity.record(scope, {
      type: 'self_enrolled',
      title: `Self-enrolled in "${course.name}"`,
      detail: 'From the Course Catalogue',
      actor: user,
      subjectType: 'course',
      subjectId: courseId,
    });

    return { enrolled: true, already: false, course_id: courseId };
  }

  /**
   * "<Learner> asked to join <course>" to the admins who can approve it (those
   * holding `assign_learning`). Never throws; always `void`-ed (§8.4).
   */
  private async notifyAccessRequested(
    scope: OrgScope,
    course: { id: number; name: string; publicId?: string | null },
    user: AuthenticatedUser,
  ): Promise<void> {
    const learnerName = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || 'A learner';
    let approvers: number[];
    try {
      approvers = await this.notifications.adminsWithPermission(scope.organizationId, 'assign_learning');
    } catch {
      return;
    }
    await this.notifications.notify({
      userIds: approvers,
      organizationId: scope.organizationId,
      type: 'course_access_requested',
      title: `${learnerName} asked to join "${course.name}"`,
      subjectName: course.name,
      body: `${learnerName} requested access to "${course.name}" from the catalogue. `
        + 'Approve or decline it from the course\'s enrolment requests.',
      link: `/admin/courses/${course.publicId ?? course.id}`,
      subjectType: 'course',
      subjectId: course.id,
      actorName: learnerName,
    });
  }

  /**
   * Two notifications when a learner adds a course to themselves: a receipt to
   * the learner, and a bell to the org's admins so L&D can see catalogue
   * activity. The learner one is transactional email; the admin one is bell
   * only (email 'none' in the catalogue), because self-enrolment can be
   * high-volume and L&D wants to see it, not have it fill their inbox.
   *
   * Never throws; always `void`-ed (§8.4).
   */
  private async notifySelfEnrolCourse(
    scope: OrgScope,
    course: { id: number; name: string; category?: string | null },
    user: AuthenticatedUser,
  ): Promise<void> {
    const f = await this.repository.courseEmailFacts(scope, course.id);
    const facts: Array<{ label: string; value: string }> = [
      { label: 'How you got it', value: 'You added it from the Course Catalogue' },
    ];
    if (course.category) facts.push({ label: 'Category', value: course.category });
    if (f.lessonCount > 0) {
      facts.push({
        label: 'Content',
        value: f.totalMinutes
          ? `${f.lessonCount} lesson${f.lessonCount === 1 ? '' : 's'} · about ${Math.round(f.totalMinutes / 6) / 10} hours`
          : `${f.lessonCount} lesson${f.lessonCount === 1 ? '' : 's'}`,
      });
    }
    facts.push({
      label: 'Assessment',
      value: f.assessmentCount > 0
        ? `Yes, ${f.assessmentCount} to pass before the course counts as complete`
        : 'None. Finishing the lessons completes this course',
    });

    void this.notifications.notify({
      userIds: [user.userId],
      organizationId: scope.organizationId,
      type: 'course_self_enrolled',
      title: `You added "${course.name}" to your learning`,
      subjectName: course.name,
      body:
        `"${course.name}" is in My Courses now because you added it from the `
        + 'catalogue. Your progress and learning hours count from here.',
      facts,
      link: '/my-courses',
      subjectType: 'course',
      subjectId: course.id,
      actorName: null,
    });

    const learnerName = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || 'A learner';
    void this.notifications.notify({
      userIds: await this.notifications.adminsOf(scope.organizationId),
      organizationId: scope.organizationId,
      type: 'self_enrolment',
      title: `${learnerName} self-enrolled in "${course.name}"`,
      subjectName: course.name,
      body: `${learnerName} added "${course.name}" to their learning from the catalogue.`,
      link: '/admin/courses',
      subjectType: 'course',
      subjectId: course.id,
      actorName: learnerName,
    });
  }

  /**
   * Can a learner reach this course from the Course Catalogue right now?
   *
   * All three conditions, in one place, because three screens ask the
   * question — the catalogue read, the create announcement and the update
   * transition test — and a course that is announced but not listed (or the
   * reverse) is the worst outcome the feature has.
   *
   * A session's companion training is excluded: it is reached by booking the
   * session, and offering it as a course would enrol somebody in a training
   * with no sitting behind it (§10.7).
   */
  private isOpenToLearners(course: {
    selfEnrol?: number | null;
    isActive: number;
    archivedAt?: string | null;
    sessionId: number | null;
  }): boolean {
    return (
      Number(course.selfEnrol ?? 0) === 1 &&
      Number(course.isActive) === 1 &&
      !course.archivedAt &&
      course.sessionId === null
    );
  }

  /**
   * Open to learners AND inside its enrolment window today (0112) — exactly
   * what the catalogue lists. The announcement asks this, so nobody is told
   * to join a course the catalogue hides. A course whose window opens later
   * is not announced when the day comes (there is no scheduler for it): see
   * the spec's known limits.
   */
  private isListedInCatalogue(course: {
    selfEnrol?: number | null;
    isActive: number;
    archivedAt?: string | null;
    sessionId: number | null;
    availableFrom?: string | null;
    availableUntil?: string | null;
  }): boolean {
    return this.isOpenToLearners(course) && windowState(course, localDay()) === 'open';
  }

  /**
   * "<Course> is now open to join" to every active learner who does not
   * already have it.
   *
   * Never throws and is always `void`ed by its callers (§8.4). One multi-row
   * insert for the whole audience (§7.1), so opening a course to a
   * 500-learner tenant is one statement rather than 500.
   */
  private async announceOpenCourse(
    scope: OrgScope,
    course: {
      id: number;
      name: string;
      category: string | null;
      enrolmentRequiresApproval?: number | null;
    },
  ): Promise<void> {
    /*
     * The same panel the assignment email uses, with the opposite first
     * line: this one is THEIRS TO TAKE, not something somebody gave them.
     * §10.3.1.19 draws the same distinction on the catalogue page —
     * "nothing in it is theirs until they press the button" — and an email
     * that did not say which would read exactly like an assignment.
     */
    const f = await this.repository.courseEmailFacts(scope, course.id);
    const facts: Array<{ label: string; value: string }> = [
      {
        label: 'How to get it',
        value: Number(course.enrolmentRequiresApproval ?? 0) === 1
          ? 'Request access from the Course Catalogue; your L&D team approves it'
          : 'Add it yourself from the Course Catalogue',
      },
    ];
    if (course.category) facts.push({ label: 'Category', value: course.category });
    if (f.lessonCount > 0) {
      facts.push({
        label: 'Content',
        value: f.totalMinutes
          ? `${f.lessonCount} lesson${f.lessonCount === 1 ? '' : 's'} · about ${Math.round(f.totalMinutes / 6) / 10} hours`
          : `${f.lessonCount} lesson${f.lessonCount === 1 ? '' : 's'}`,
      });
    }
    facts.push({
      label: 'Assessment',
      value: f.assessmentCount > 0
        ? `Yes, ${f.assessmentCount} to pass before the course counts as complete`
        : 'None. Finishing the lessons completes this course',
    });
    if (f.journeyTitles) {
      facts.push({ label: 'Part of a learning path', value: f.journeyTitles });
    }

    await this.notifications.notify({
      userIds: await this.notifications.learnersForOpenCourse(
        scope.organizationId,
        course.id,
      ),
      organizationId: scope.organizationId,
      type: 'course_open_enrolment',
      title: `"${course.name}" is open to join`,
      subjectName: course.name,
      body: `${course.name} is now open to everyone at your organisation. `
        + 'Nothing is added to your courses until you choose it.',
      facts,
      link: '/catalogue',
      subjectType: 'course',
      subjectId: course.id,
      actorName: 'Your L&D team',
    });
  }

  async update(scope: OrgScope, courseId: number, dto: CourseDto) {
    const existing = await this.repository.findById(scope, courseId);
    if (!existing) throw new NotFoundException('Course not found');
    this.assertNotGlobalContent(scope, existing.organizationId, 'course');
    this.assertNotSessionTraining(existing.sessionId);
    this.assertNotExternalCertification(existing.externalCertificationId);

    /**
     * Omitted means "leave it alone" — for the picture as much as for the
     * flag below it. The settings form sends name, description and the
     * publish switch; before this, that patch also blanked the thumbnail,
     * so an admin lost the course's picture by renaming it.
     *
     * An explicit null is a removal, and only then is the stored file dropped.
     */
    const thumbnailUrl =
      dto.thumbnail_url === undefined
        ? existing.thumbnailUrl
        : dto.thumbnail_url === null
          ? null
          : this.media.assertCourseThumbnail(dto.thumbnail_url);

    /*
     * Completion rule (0108). Omitted keeps it. A CHANGED rule applies to new
     * completions only: everyone complete under the current definition is
     * recorded first, so tightening a rule never takes a completion away
     * (plan decision 2026-12-11; see migration 0108).
     */
    let completionRule = existing.completionRule ?? null;
    if (dto.completion_rule !== undefined) {
      const next = await this.assertCompletionRule(courseId, dto.completion_rule);
      const current = (() => {
        try {
          return normaliseCompletionRule(existing.completionRule ?? null);
        } catch {
          return null;
        }
      })();
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        await this.repository.recordCurrentCompletions(courseId);
      }
      completionRule = next as Record<string, unknown> | null;
    }

    const availability = this.assertAvailability(dto, existing);
    const course = await this.repository.updateCourse(scope, courseId, {
      ...availability,
      completionRule,
      name: dto.name,
      description: dto.description ?? null,
      thumbnailUrl,
      // Omitted means "leave it alone". Renaming a course must not hide it
      // from every learner as a side effect.
      isActive: dto.is_active ?? existing.isActive === 1,
      // Same rule for all four new fields: the settings form does not send
      // them, and a partial patch must not clear a course's category.
      category: dto.category === undefined ? existing.category : dto.category,
      isMandatory:
        dto.is_mandatory === undefined
          ? existing.isMandatory === 1
          : dto.is_mandatory,
      expiryMonths: nextExpiryMonths(dto, existing),
      tags: dto.tags === undefined ? existing.tags : dto.tags,
      // Omitted means "leave it alone", the same rule as the four above: the
      // settings form does not send either field, and a rename must not turn
      // a course's survey off or drop its chosen template.
      feedbackEnabled:
        dto.feedback_enabled === undefined
          ? existing.feedbackEnabled === 1
          : dto.feedback_enabled,
      feedbackTemplateId:
        dto.feedback_template_id === undefined
          ? existing.feedbackTemplateId
          : dto.feedback_template_id,
      selfEnrol:
        dto.self_enrol === undefined
          ? existing.selfEnrol === 1
          : dto.self_enrol,
      // 0105 — omitted keeps the stored value, never a reset (PUT is a full
      // replace for the fields it names, and older clients name neither).
      certificateEnabled:
        dto.certificate_enabled === undefined
          ? existing.certificateEnabled === 1
          : dto.certificate_enabled,
      learningObjectives:
        dto.learning_objectives === undefined
          ? (existing.learningObjectives ?? [])
          : dto.learning_objectives,
    });

    // Only once the row is written, and only for the picture it no longer
    // points at (§8.4 — a failed delete must not fail the edit).
    if (existing.thumbnailUrl && existing.thumbnailUrl !== thumbnailUrl) {
      await this.media.discardCourseThumbnail(existing.thumbnailUrl);
    }

    /*
     * Announce only on the TRANSITION into being open, never on every save.
     *
     * The settings form posts the whole course on every edit, so without the
     * before/after comparison, fixing a typo in the description would
     * re-announce the course to every learner who has not taken it. §10.18
     * records the identical trap on a session's trainer, and the fix is the
     * same shape.
     *
     * It fires for either half of "open": switching self-enrolment on, and
     * publishing a draft that already had it on. Both are the moment a
     * learner can first act.
     */
    if (!this.isListedInCatalogue(existing) && this.isListedInCatalogue(course)) {
      void this.announceOpenCourse(scope, course);
    }

    return { course: this.shape(course) };
  }

  async remove(scope: OrgScope, courseId: number) {
    // Read before the delete: once the row is gone nothing records which
    // file was its picture. A foreign id is a 404 (§5.3), never a silent
    // "Course deleted" that deleted nothing.
    const existing = await this.repository.findById(scope, courseId);
    if (!existing) throw new NotFoundException('Course not found');
    this.assertNotGlobalContent(scope, existing.organizationId, 'course');
    this.assertNotSessionTraining(existing.sessionId);
    await this.repository.deleteCourse(scope, courseId);
    await this.media.discardCourseThumbnail(existing?.thumbnailUrl);
    return { message: 'Course deleted' };
  }

  /**
   * Duplicate a course (brief item 11, specs/course-duplicate.md): a new
   * DRAFT named "Copy of <name>" with the same structure and content, built
   * in one transaction by the repository. Learners and their activity are
   * never copied; stored files are shared and reference-checked on delete.
   *
   * Refused (422) with the same rules as editing, because the copy would carry
   * content this org may not author from:
   *   - a platform-owned course this org cannot edit (its files and content
   *     belong to the platform; an org gets it by assignment, not by copy);
   *   - a live session's training (generated from its session; a copy would
   *     be a course with a `session` lesson and no session behind it);
   *   - an external certification's or an xAPI completion's companion course
   *     (one learner's record, not a library entry).
   * An archived course may be duplicated; the copy is not archived.
   */
  async duplicate(scope: OrgScope, courseId: number, actor?: AuthenticatedUser) {
    const source = await this.repository.findById(scope, courseId);
    if (!source) throw new NotFoundException('Course not found');
    this.assertNotGlobalContent(scope, source.organizationId, 'course');
    this.assertNotSessionTraining(source.sessionId);
    this.assertNotExternalCertification(source.externalCertificationId);
    if (source.xapiCompletionId) {
      throw new UnprocessableEntityException(
        'This is an external completion a learner\'s other system reported, not a ' +
          'course in your library. It cannot be duplicated.',
      );
    }

    const name = `Copy of ${source.name}`;
    const created = await this.repository.duplicateCourse(scope, courseId, name);
    // Deleted between the read and the transaction.
    if (!created) throw new NotFoundException('Course not found');

    await this.tutorIngest.enqueueCourse(created.id, 'course duplicated');
    await this.activity.record(scope, {
      type: 'course_duplicated',
      detail: `Duplicated "${source.name}" as "${name}"`,
      actor: actor ?? null,
      subjectType: 'course',
      subjectId: created.id,
    });

    return this.get(scope, created.id);
  }

  /* ── Modules ── */

  /**
   * Modules with their lessons nested. Two queries total — the modules and all
   * their lessons — then grouped in memory.
   */
  async listModules(scope: OrgScope, courseId: number) {
    const [modules, allLessons] = await Promise.all([
      this.repository.listModules(scope, courseId),
      this.repository.listLessonsForCourse(scope, courseId),
    ]);

    const lessonsByModule = new Map<number, unknown[]>();
    for (const lesson of allLessons) {
      const key = Number(lesson.module_id);
      const list = lessonsByModule.get(key);
      if (list) list.push(lesson);
      else lessonsByModule.set(key, [lesson]);
    }

    return {
      modules: modules.map((module) => ({
        ...module,
        lessons: lessonsByModule.get(Number(module.id)) ?? [],
      })),
    };
  }

  async createModule(scope: OrgScope, courseId: number, dto: ModuleDto) {
    // Existence AND ownership in one read — a foreign course id must 404
    // rather than let a cross-org module get created against it (§5.3).
    const course = await this.repository.findById(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    this.assertNotSessionTraining(course.sessionId);

    const sortOrder = await this.repository.nextModuleSortOrder(scope, courseId);
    const module = await this.repository.createModule({
      organizationId: scope.organizationId,
      courseId,
      title: dto.title,
      description: dto.description ?? null,
      sortOrder,
    });
    return { module };
  }

  async updateModule(scope: OrgScope, moduleId: number, dto: ModuleDto) {
    const current = await this.repository.findModuleById(scope, moduleId);
    if (!current) throw new NotFoundException('Module not found');
    this.assertNotSessionTraining(
      await this.repository.findSessionIdForModule(scope, moduleId),
    );

    const module = await this.repository.updateModule(scope, moduleId, {
      title: dto.title,
      description: dto.description ?? null,
      isActive: dto.is_active ?? current.isActive === 1,
      sortOrder: dto.sort_order ?? current.sortOrder,
    });
    if (!module) throw new NotFoundException('Module not found');
    return { module };
  }

  async removeModule(scope: OrgScope, moduleId: number) {
    this.assertNotSessionTraining(
      await this.repository.findSessionIdForModule(scope, moduleId),
    );
    const existing = await this.repository.findModuleById(scope, moduleId);
    await this.repository.deleteModule(scope, moduleId);
    // Its lessons are staged now: learners cannot open them, nor can the tutor.
    if (existing) await this.tutorIngest.removeIneligibleInCourse(existing.courseId);
    return { message: 'Module deleted' };
  }

  /* ── Lessons ── */

  async listLessons(scope: OrgScope, moduleId: number) {
    const lessons = await this.repository.listLessonsByModule(scope, moduleId);
    return { lessons: await this.withResources(scope, lessons) };
  }

  /**
   * Attaches each lesson's supporting resources.
   *
   * One query for the whole page rather than one per lesson — the editor lists
   * every lesson in a module at once, and a query per row is the N+1 §7.1 exists
   * to stop.
   */
  private async withResources<T extends { id: number }>(
    scope: OrgScope,
    lessons: T[],
  ) {
    const rows = await this.repository.listResourcesForLessons(
      scope,
      lessons.map((lesson) => Number(lesson.id)),
    );

    const byLesson = new Map<number, typeof rows>();
    for (const row of rows) {
      const key = Number(row.lesson_id);
      const list = byLesson.get(key);
      if (list) list.push(row);
      else byLesson.set(key, [row]);
    }

    return lessons.map((lesson) => ({
      ...lesson,
      resources: byLesson.get(Number(lesson.id)) ?? [],
    }));
  }

  /**
   * Every lesson in a course — placed and staged — for the authoring page.
   */
  async listCourseLessons(scope: OrgScope, courseId: number) {
    const course = await this.repository.findById(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    const rows = await this.repository.listCourseLessons(scope, courseId);
    return {
      lessons: rows.map((r) => ({
        ...r,
        is_active: Number(r.is_active) === 1,
        is_preview: Number(r.is_preview) === 1,
        // The field the authoring UI actually branches on. Derived here so
        // the browser never has to know that "staged" means a null module.
        staged: r.module_id === null,
        // 0107: the stored method is null for "the type's default"; this is
        // what that default resolves to, so the editor can show it.
        completion_method_effective: effectiveCompletionMethod(
          String(r.content_type),
          (r.completion_method as string | null) ?? null,
        ),
      })),
    };
  }

  /**
   * Move a lesson into a module, or back to staged (`moduleId: null`).
   *
   * UNLINKING IS NOT DELETING, and that distinction is the whole feature: the
   * lesson keeps its content, its resources and its attached assessment, and
   * stops being delivered until it is placed again.
   */
  async setLessonModule(
    scope: OrgScope,
    lessonId: number,
    moduleId: number | null,
  ) {
    const lesson = await this.repository.findLessonById(scope, lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');
    this.assertNotSessionTraining(
      await this.repository.findSessionIdForLesson(scope, lessonId),
    );

    let sortOrder: number;
    if (moduleId === null) {
      sortOrder = await this.repository.nextCourseLessonSortOrder(
        scope,
        lesson.courseId,
      );
    } else {
      const module = await this.repository.findModuleById(scope, moduleId);
      if (!module) throw new NotFoundException('Module not found');
      // Both belong to the same course, or the lesson would be in two places.
      if (module.courseId !== lesson.courseId) {
        throw new UnprocessableEntityException(
          'That module belongs to a different course.',
        );
      }
      sortOrder = await this.repository.nextLessonSortOrder(scope, moduleId);
    }

    const updated = await this.repository.setLessonModule(
      scope,
      lessonId,
      moduleId,
      sortOrder,
    );
    if (!updated) throw new NotFoundException('Lesson not found');
    await this.tutorIngest.enqueueLesson(lessonId, 'lesson moved');
    return { lesson: { ...updated, staged: updated.moduleId === null } };
  }

  /**
   * Create a lesson INSIDE a module. The course is taken from the module, so
   * the two can never disagree.
   */
  async createLesson(scope: OrgScope, moduleId: number, dto: CreateLessonDto) {
    // Existence AND ownership in one read — a foreign module id must 404
    // rather than let a cross-org lesson get created against it (§5.3).
    const module = await this.repository.findModuleById(scope, moduleId);
    if (!module) throw new NotFoundException('Module not found');
    this.assertNotSessionTraining(
      await this.repository.findSessionIdForModule(scope, moduleId),
    );
    return this.insertLesson(scope, module.courseId, moduleId, dto);
  }

  /**
   * Create a lesson at COURSE level, optionally already in a module.
   *
   * This is what the authoring flow uses: write the lesson, arrange it later.
   * A lesson with no module is STAGED — invisible to learners and counting for
   * nothing until it is linked (see migration 0020, which explains why that is
   * what keeps the rest of the system correct).
   */
  async createCourseLesson(
    scope: OrgScope,
    courseId: number,
    dto: CreateLessonDto,
  ) {
    const course = await this.repository.findById(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    this.assertNotGlobalContent(scope, course.organizationId, 'course');
    this.assertNotSessionTraining(course.sessionId);

    let moduleId: number | null = null;
    if (dto.module_id != null) {
      const module = await this.repository.findModuleById(scope, dto.module_id);
      if (!module) throw new NotFoundException('Module not found');
      // A module from another course would put the lesson in two places at
      // once — its own course_id and its module's.
      if (module.courseId !== courseId) {
        throw new UnprocessableEntityException(
          'That module belongs to a different course.',
        );
      }
      moduleId = module.id;
    }
    return this.insertLesson(scope, courseId, moduleId, dto);
  }

  /** Everything both create paths share. */
  private async insertLesson(
    scope: OrgScope,
    courseId: number,
    moduleId: number | null,
    dto: CreateLessonDto,
  ) {

    const contentType = dto.content_type || 'video';
    const isScorm = contentType === 'scorm';
    const isDocument = isDocumentLike(contentType);
    const sortOrder =
      dto.sort_order ??
      (moduleId === null
        // A staged lesson is ordered within the course's staging list, not
        // within a module it is not in.
        ? await this.repository.nextCourseLessonSortOrder(scope, courseId)
        : await this.repository.nextLessonSortOrder(scope, moduleId));

    const documentKey = isDocument ? (dto.document_key ?? null) : null;
    // Proven to exist in storage before the row records it: otherwise a failed
    // upload leaves the lesson pointing at nothing and the learner is the one
    // who finds out.
    const documentSize = documentKey
      ? (await this.media.verifyUploadedDocument(documentKey)).sizeBytes
      : null;

    /*
     * A video may now be attached by the SAVE, not only by a later confirm.
     *
     * Without this a new video lesson could not carry its video at all:
     * `assertLessonContent` was called with no `videoKey`, so it demanded a
     * URL and refused every genuine upload with "Upload a video or provide a
     * link to one" — immediately after the upload had succeeded.
     *
     * Verified before the row records it, exactly as the document key is:
     * a key that does not exist, or does not sit under a prefix this lesson
     * may claim, must not reach the column.
     */
    const videoKey = contentType === 'video' ? (dto.video_key ?? null) : null;
    if (videoKey) await this.media.verifyUploadedVideo(videoKey);

    // A text lesson's body, sanitised before anything validates or stores it
    // (0106). Every other type keeps none.
    const isText = contentType === 'text';
    const bodyHtml = isText && dto.body_html ? sanitizeLessonHtml(dto.body_html) : null;

    this.assertLessonContent({
      contentType,
      contentUrl: isText ? null : (dto.content_url ?? null),
      documentKey,
      videoKey,
      scormPackageId: dto.scorm_package_id ?? null,
      durationMinutes: dto.duration_minutes ?? null,
      bodyHtml,
    });

    // A SCORM package referenced from the body must belong to this
    // organization. `lessons.scorm_package_id` is a single-column FK, so the
    // database will happily accept another org's id (§3.5) — an admin who
    // cannot see a package could otherwise embed it by guessing, and its title
    // and version would surface through the learner-detail read (§3.4, §6.15).
    if (isScorm && dto.scorm_package_id != null) {
      await this.scorm.assertPackageInScope(scope, dto.scorm_package_id);
    }

    const completion = this.completionSettings(
      contentType,
      dto.completion_method ?? null,
      dto.completion_threshold ?? null,
    );

    const lesson = await this.repository.createLesson({
      completionMethod: completion.method,
      completionThreshold: completion.threshold,
      organizationId: scope.organizationId,
      courseId,
      moduleId,
      title: dto.title,
      description: dto.description ?? null,
      contentType,
      // A lesson is either a URL or a SCORM package, never both; a text
      // lesson is its body.
      contentUrl: isScorm || isText ? null : (dto.content_url ?? null),
      bodyHtml,
      scormPackageId: isScorm ? (dto.scorm_package_id ?? null) : null,
      documentKey,
      documentName: documentKey ? (dto.document_name ?? null) : null,
      documentMime: documentKey ? (dto.document_mime ?? null) : null,
      documentSizeBytes: documentSize,
      videoKey,
      videoDurationSeconds: videoKey ? (dto.video_duration_seconds ?? null) : null,
      durationMinutes: dto.duration_minutes ?? null,
      sortOrder,
      isPreview: dto.is_preview ? 1 : 0,
      isActive: dto.is_active !== false ? 1 : 0,
    });

    /**
     * The lesson row exists, so the package it references is no longer
     * provisional. Claiming AFTER the write, never before: the whole point is
     * that a package uploaded by the lesson editor stays sweepable until a
     * lesson actually lands, and claiming it up front would recreate the
     * orphan problem migration 0010 exists to fix.
     */
    if (lesson.scormPackageId != null) {
      await this.scorm.claimPackage(scope, lesson.scormPackageId);
    }

    await this.tutorIngest.enqueueLesson(lesson.id, 'lesson created');
    return { lesson };
  }

  async updateLesson(scope: OrgScope, lessonId: number, dto: UpdateLessonDto) {
    const current = await this.repository.findLessonById(scope, lessonId);
    if (!current) throw new NotFoundException('Lesson not found');
    this.assertNotSessionTraining(
      await this.repository.findSessionIdForLesson(scope, lessonId),
    );

    const contentType = dto.content_type ?? current.contentType;
    const isScorm = contentType === 'scorm';
    const isDocument = isDocumentLike(contentType);

    const isText = contentType === 'text';
    const contentUrl = isScorm || isText
      ? null
      : dto.content_url !== undefined
        ? dto.content_url
        : current.contentUrl;
    // Omitted keeps the stored body; a lesson that is no longer text keeps none.
    const bodyHtml = !isText
      ? null
      : dto.body_html !== undefined
        ? (dto.body_html ? sanitizeLessonHtml(dto.body_html) : null)
        : current.bodyHtml;
    const durationMinutes =
      dto.duration_minutes !== undefined
        ? dto.duration_minutes
        : current.durationMinutes;

    // A lesson that is no longer a document keeps no document. Its object is
    // dropped below, once the row no longer names it.
    const requestedKey =
      dto.document_key !== undefined ? dto.document_key : current.documentKey;
    const documentKey = isDocument ? (requestedKey ?? null) : null;

    const replacedKey =
      current.documentKey && current.documentKey !== documentKey
        ? current.documentKey
        : null;

    let documentSize = current.documentSizeBytes;
    if (documentKey && documentKey !== current.documentKey) {
      documentSize = (await this.media.verifyUploadedDocument(documentKey))
        .sizeBytes;
    } else if (!documentKey) {
      documentSize = null;
    }

    /*
     * The video, merged the same way the document is — an OMITTED key means
     * "leave it alone", an explicit null means "remove it" (§10.10). Without
     * the merge, an ordinary title edit on a video lesson would arrive with
     * no `video_key` and be read as a lesson with no content.
     *
     * A lesson that is no longer a video keeps no video key, mirroring the
     * document rule directly above.
     */
    const requestedVideoKey =
      dto.video_key !== undefined ? dto.video_key : current.videoKey;
    const videoKey = contentType === 'video' ? (requestedVideoKey ?? null) : null;
    if (videoKey && videoKey !== current.videoKey) {
      await this.media.verifyUploadedVideo(videoKey);
    }

    this.assertLessonContent({
      contentType,
      contentUrl,
      documentKey,
      videoKey,
      scormPackageId: isScorm
        ? (dto.scorm_package_id !== undefined
            ? dto.scorm_package_id
            : current.scormPackageId)
        : null,
      durationMinutes,
      bodyHtml,
    });

    // Same guard as createLesson: an id arriving in the body is caller-supplied
    // and the single-column FK cannot reject a foreign org's package (§3.4).
    // Only checked when the request actually supplies one — an unchanged
    // lesson keeps a package that was already validated on the way in.
    if (isScorm && dto.scorm_package_id != null) {
      await this.scorm.assertPackageInScope(scope, dto.scorm_package_id);
    }

    /*
     * Completion method (0107). Omitted keeps the stored value — unless the
     * type changed and the stored method does not fit the new type, in which
     * case it falls back to the new type's default rather than refusing an
     * edit the admin did not make. An explicit value is always validated.
     */
    let completion: { method: string | null; threshold: number | null };
    if (dto.completion_method !== undefined) {
      completion = this.completionSettings(
        contentType,
        dto.completion_method,
        dto.completion_threshold !== undefined
          ? dto.completion_threshold
          : current.completionThreshold,
      );
    } else {
      try {
        completion = resolveCompletionSettings(
          contentType,
          current.completionMethod,
          dto.completion_threshold !== undefined
            ? dto.completion_threshold
            : current.completionThreshold,
        );
      } catch (error) {
        if (contentType === current.contentType) {
          throw new UnprocessableEntityException((error as Error).message);
        }
        completion = { method: null, threshold: null };
      }
    }

    const lesson = await this.repository.updateLesson(scope, lessonId, {
      completionMethod: completion.method,
      completionThreshold: completion.threshold,
      title: dto.title ?? current.title,
      description:
        dto.description !== undefined ? dto.description : current.description,
      contentType,
      contentUrl,
      bodyHtml,
      scormPackageId: isScorm
        ? dto.scorm_package_id !== undefined
          ? dto.scorm_package_id
          : current.scormPackageId
        : null,
      documentKey,
      documentName: documentKey
        ? (dto.document_name !== undefined
            ? dto.document_name
            : current.documentName)
        : null,
      documentMime: documentKey
        ? (dto.document_mime !== undefined
            ? dto.document_mime
            : current.documentMime)
        : null,
      videoKey,
      videoDurationSeconds: videoKey
        ? (dto.video_duration_seconds !== undefined
            ? dto.video_duration_seconds
            : current.videoDurationSeconds)
        : null,
      documentSizeBytes: documentSize,
      durationMinutes,
      sortOrder: dto.sort_order !== undefined ? dto.sort_order : current.sortOrder,
      isPreview:
        dto.is_preview !== undefined
          ? dto.is_preview
            ? 1
            : 0
          : current.isPreview,
      isActive:
        dto.is_active !== undefined ? (dto.is_active ? 1 : 0) : current.isActive,
    });

    // Only after the row has stopped naming it. Best-effort (§8.4): an orphaned
    // object costs storage, a thrown error costs the admin their edit.
    await this.media.discardObject(replacedKey);

    /**
     * Same as createLesson: the row now references the package, so it stops
     * being provisional. Claiming after the write is what keeps an abandoned
     * lesson-editor upload sweepable (migration 0010).
     */
    if (lesson.scormPackageId != null) {
      await this.scorm.claimPackage(scope, lesson.scormPackageId);
    }

    // Re-reads what changed; a lesson made inactive loses its chunks now.
    await this.tutorIngest.enqueueLesson(lessonId, 'lesson updated');
    return { lesson };
  }

  async removeLesson(scope: OrgScope, lessonId: number) {
    this.assertNotSessionTraining(
      await this.repository.findSessionIdForLesson(scope, lessonId),
    );
    // Read the stored keys while the rows still name them: the lesson's own
    // media, and its resources' files (the rows cascade, the objects do not).
    const lesson = await this.repository.findLessonById(scope, lessonId);
    const resources = await this.repository.listResourcesForKeys(scope, lessonId);
    await this.repository.deleteLesson(scope, lessonId);
    await this.tutorIngest.removeLesson(lessonId);
    // Then drop each object, AFTER the rows are gone, and only when no other
    // row still names it: a duplicated course shares these files (0113).
    // Best-effort: a storage hiccup must not block deleting the lesson (§8.4).
    await this.media.discardObjects([
      lesson?.videoKey,
      lesson?.captionKey,
      lesson?.documentKey,
      ...resources.map((r) => r.file_key),
    ]);
    return { message: 'Lesson deleted' };
  }

  /* ── Assignments ── */

  async listAssignments(scope: OrgScope, courseId: number) {
    const [assignments, scormRows] = await Promise.all([
      this.repository.listAssignments(scope, courseId),
      this.repository.listScormResultsForCourse(scope, courseId),
    ]);

    const scormByUser = new Map<number, unknown[]>();
    for (const row of scormRows) {
      const key = Number(row.user_id);
      const list = scormByUser.get(key);
      if (list) list.push(row);
      else scormByUser.set(key, [row]);
    }

    return {
      assignments: assignments.map((assignment) => ({
        ...assignment,
        scorm_results: scormByUser.get(Number(assignment.user_id)) ?? [],
      })),
    };
  }

  /**
   * Bulk assign, in one statement.
   *
   * Returns how many were NEWLY created — learners already on the course are
   * skipped by the unique constraint — so the UI can report "assigned 7 of 12"
   * instead of implying it enrolled everyone it was handed.
   */
  async createAssignments(
    scope: OrgScope,
    courseId: number,
    dto: BulkAssignmentDto,
    adminId: number,
    actor?: AuthenticatedUser,
  ) {
    // A foreign course id must 404 rather than create activity rows that
    // point at another org's course under this org's organization_id (§5.3).
    const target = await this.repository.findById(scope, courseId);
    this.assertAssignable(target);

    // user_ids are caller-supplied; narrow them to this org so a foreign id
    // is a 404 rather than a constraint violation surfacing as a 500.
    const inScope = await this.repository.filterLearnersInOrg(
      scope,
      dto.user_ids,
    );
    if (inScope.length !== dto.user_ids.length) {
      throw new NotFoundException('One or more learners were not found');
    }

    /*
     * Availability (0112). The window only refuses when somebody NEW would be
     * enrolled: re-running an assignment to move the due date of people who
     * already hold the course stays possible after it closes. The seat check
     * runs inside the insert's transaction, all or nothing. An admin
     * assignment is itself the approval: never held pending, and it settles
     * the learners' pending requests as approved.
     */
    const closed = windowRefusal(target!, localDay());
    if (closed && (await this.repository.countWithoutAssignment(courseId, inScope)) > 0) {
      this.refuse(closed);
    }

    const result = await this.repository.createAssignments({
      organizationId: scope.organizationId,
      userIds: inScope,
      courseId,
      assignedBy: adminId,
      dueDate: dto.due_date ?? null,
      seatLimit: target!.seatLimit,
      courseName: target!.name,
    });
    if (result.refusal) this.refuse(result.refusal);
    const assigned = result.inserted;

    // ONE row for the whole action, never one per learner (§7.1 in spirit —
    // and the panel would otherwise be fifteen identical lines).
    await this.activity.record(scope, {
      type: 'learning_assigned',
      detail: `Assigned a course to ${assigned} learner${assigned === 1 ? '' : 's'}`,
      actor: actor ?? null,
      subjectType: 'course',
      subjectId: courseId,
    });

    /*
     * The NOTIFICATION is the opposite shape to the activity row above: one
     * per learner, because each of them is being told something about their
     * own workload. That is the whole distinction between the two tables
     * (`0030_notifications.sql`), and it is why this is a fan-out while the
     * line above is a single row.
     *
     * `inScope`, not the rows the insert created: an already-assigned learner
     * whose due date just moved still wants telling. Best-effort and
     * unawaited (§8.4) — an assignment must not fail over a bell.
     */
    const course = await this.repository.findById(scope, courseId);

    /*
     * What the email says about the course, beyond its name.
     *
     * Read ONCE per action, not per learner: these are properties of the
     * course, and the same assignment may go to forty people. Composed
     * into display strings here and frozen onto the outbox row (0041),
     * because the queue drains later and a course that gains an
     * assessment in between must not retroactively change what the email
     * claimed at the time.
     *
     * Each line is omitted when it has nothing to say. "Assessment: none"
     * is noise; the absence of the row is the same information with less
     * to read.
     */
    const f = await this.repository.courseEmailFacts(scope, courseId);
    const facts: Array<{ label: string; value: string }> = [];
    facts.push({ label: 'How you got it', value: 'Assigned to you by your L&D team' });
    if (dto.due_date) facts.push({ label: 'Due by', value: dto.due_date });
    if (f.lessonCount > 0) {
      facts.push({
        label: 'Content',
        value: f.totalMinutes
          ? `${f.lessonCount} lesson${f.lessonCount === 1 ? '' : 's'} · about ${Math.round(f.totalMinutes / 6) / 10} hours`
          : `${f.lessonCount} lesson${f.lessonCount === 1 ? '' : 's'}`,
      });
    }
    facts.push({
      label: 'Assessment',
      value: f.assessmentCount > 0
        // Said plainly because it changes how somebody plans their time,
        // and because passing it is what the certificate depends on.
        ? `Yes, ${f.assessmentCount} to pass before the course counts as complete`
        : 'None. Finishing the lessons completes this course',
    });
    if (f.journeyTitles) {
      facts.push({ label: 'Part of a learning path', value: f.journeyTitles });
    }

    void this.notifications.notify({
      userIds: inScope,
      organizationId: scope.organizationId,
      type: 'course_assigned',
      // The BELL needs one self-contained line; the email splits the
      // action from the name through `subjectName` (0042).
      title: course?.name ? `New course: ${course.name}` : 'A new course was assigned to you',
      subjectName: course?.name ?? null,
      body: course?.name
        ? `${course.name} has been added to your learning. Everything you need is in My Courses.`
        : 'A new course has been added to your learning.',
      facts,
      link: '/my-courses',
      subjectType: 'course',
      subjectId: courseId,
      actorName: actorLabel(actor),
      exceptUserId: adminId,
    });

    return { assigned, requested: dto.user_ids.length };
  }

  /**
   * Assigning an already-assigned learner is not an error — it updates the due
   * date and reports "Assignment updated", which is what the assign-learning
   * screen expects when an admin re-submits.
   */
  async assign(
    scope: OrgScope,
    courseId: number,
    adminId: number,
    dto: CreateAssignmentDto,
  ) {
    // A foreign course id must 404 rather than create an activity row that
    // points at another org's course under this org's organization_id (§5.3).
    const target = await this.repository.findById(scope, courseId);
    this.assertAssignable(target);

    const learner = await this.repository.findLearner(scope, dto.user_id);
    if (!learner) throw new NotFoundException('Learner not found');

    const existing = await this.repository.findAssignment(
      scope,
      dto.user_id,
      courseId,
    );
    if (existing) {
      if (dto.due_date) {
        await this.repository.updateAssignmentDueDate(
          scope,
          dto.user_id,
          courseId,
          dto.due_date,
        );
      }
      return { created: false, body: { message: 'Assignment updated' } };
    }

    // Availability (0112): the window and the seat limit bind an admin too.
    // Approval does not — the admin assigning IS the approval.
    const closed = windowRefusal(target!, localDay());
    if (closed) this.refuse(closed);

    const result = await this.repository.createAssignment({
      organizationId: scope.organizationId,
      userId: dto.user_id,
      courseId,
      assignedBy: adminId,
      dueDate: dto.due_date ?? null,
      seatLimit: target!.seatLimit,
      courseName: target!.name,
    });
    if (result.refusal) this.refuse(result.refusal);

    return { created: true, body: { message: 'User assigned successfully' } };
  }

  /* ── Enrolment requests (0112) ── */

  async listEnrolmentRequests(
    scope: OrgScope,
    courseId: number,
    status: 'pending' | 'approved' | 'rejected' | 'all' = 'pending',
  ) {
    const course = await this.repository.findById(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    const [rows, taken] = await Promise.all([
      this.repository.listRequests(scope, courseId, status),
      this.repository.seatsTaken(scope, courseId),
    ]);
    return {
      course: {
        id: course.id,
        public_id: course.publicId ?? null,
        name: course.name,
        enrolment_requires_approval: Number(course.enrolmentRequiresApproval ?? 0) === 1,
        availability: windowState(course, localDay()),
        seat_limit: course.seatLimit ?? null,
        seats_taken: taken,
        seats_left: seatsLeft(course.seatLimit, taken),
      },
      requests: rows.map((r) => ({
        id: Number(r.id),
        course_id: Number(r.course_id),
        status: r.status,
        requested_at: r.requested_at,
        decided_at: r.decided_at,
        reason: r.decision_reason,
        user: {
          id: Number(r.user_id),
          first_name: r.first_name,
          last_name: r.last_name,
          email: r.email,
          department: r.department,
        },
        decided_by: r.decided_by_id
          ? {
              id: Number(r.decided_by_id),
              name: `${r.decided_by_first_name ?? ''} ${r.decided_by_last_name ?? ''}`.trim(),
            }
          : null,
      })),
    };
  }

  /** A pending request of this course in this org, or 404 / 409. */
  private async pendingRequestOr404(scope: OrgScope, courseId: number, requestId: number) {
    const request = await this.repository.findRequest(scope, courseId, requestId);
    if (!request) throw new NotFoundException('Enrolment request not found');
    if (request.status !== 'pending') {
      throw new ConflictException({
        message: `This request was already ${request.status}.`,
        code: 'already_decided',
      });
    }
    return request;
  }

  /**
   * Approve: enrol the learner. The window and seat limit apply exactly as
   * they do to an admin assignment (409 `not_open_yet` / `closed` / `full`,
   * and the request stays pending so it can be approved once there is room).
   * The assignment is the learner's own catalogue choice, so `assigned_by` is
   * the learner (it reads as a self-enrolment everywhere) and the request
   * records who approved it. No due date unless the approver sends one.
   */
  async approveEnrolmentRequest(
    scope: OrgScope,
    courseId: number,
    requestId: number,
    dto: ApproveEnrolmentRequestDto,
    admin: AuthenticatedUser,
  ) {
    const request = await this.pendingRequestOr404(scope, courseId, requestId);
    const course = await this.repository.findById(scope, courseId);
    this.assertAssignable(course);
    const learnerId = Number(request.user_id);
    if (!(await this.repository.findLearner(scope, learnerId))) {
      throw new NotFoundException('Learner not found');
    }
    const closed = windowRefusal(course!, localDay());
    if (closed) this.refuse(closed);

    const result = await this.repository.createAssignment({
      organizationId: scope.organizationId,
      userId: learnerId,
      courseId,
      assignedBy: learnerId,
      dueDate: dto.due_date ?? null,
      seatLimit: course!.seatLimit,
      courseName: course!.name,
      decidedBy: admin.userId,
    });
    if (result.refusal) this.refuse(result.refusal);

    void this.notifications.notify({
      userIds: [learnerId],
      organizationId: scope.organizationId,
      type: 'course_access_approved',
      title: `You can start "${course!.name}"`,
      subjectName: course!.name,
      body: `Your request to join "${course!.name}" was approved. It is in My Courses now.`,
      facts: dto.due_date ? [{ label: 'Due by', value: dto.due_date }] : [],
      link: '/my-courses',
      subjectType: 'course',
      subjectId: courseId,
      actorName: actorLabel(admin),
    });
    void this.activity.record(scope, {
      type: 'course_access_approved',
      detail: `Approved a request to join "${course!.name}"`,
      actor: admin,
      subjectType: 'course',
      subjectId: courseId,
    });

    return { request: { id: requestId, status: 'approved' as const }, enrolled: result.inserted > 0 };
  }

  async rejectEnrolmentRequest(
    scope: OrgScope,
    courseId: number,
    requestId: number,
    dto: RejectEnrolmentRequestDto,
    admin: AuthenticatedUser,
  ) {
    const request = await this.pendingRequestOr404(scope, courseId, requestId);
    const course = await this.repository.findById(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');
    const reason = dto.reason?.trim() || null;
    const done = await this.repository.rejectRequest(scope, requestId, admin.userId, reason);
    if (!done) {
      throw new ConflictException({ message: 'This request was already decided.', code: 'already_decided' });
    }

    void this.notifications.notify({
      userIds: [Number(request.user_id)],
      organizationId: scope.organizationId,
      type: 'course_access_rejected',
      title: `Your request to join "${course.name}" was not approved`,
      subjectName: course.name,
      body: reason
        ? `Your request to join "${course.name}" was not approved. Reason: ${reason}`
        : `Your request to join "${course.name}" was not approved. Ask your L&D team if you have questions.`,
      facts: reason ? [{ label: 'Reason', value: reason }] : [],
      link: '/catalogue',
      subjectType: 'course',
      subjectId: courseId,
      actorName: actorLabel(admin),
    });
    void this.activity.record(scope, {
      type: 'course_access_rejected',
      detail: `Declined a request to join "${course.name}"`,
      actor: admin,
      subjectType: 'course',
      subjectId: courseId,
    });

    return { request: { id: requestId, status: 'rejected' as const } };
  }

  async removeAssignment(scope: OrgScope, assignmentId: number) {
    await this.repository.deleteAssignment(scope, assignmentId);
    return { message: 'Assignment removed' };
  }
}

/**
 * The renewal cadence a course should end up with after an edit.
 *
 * Three rules, in order, and the last one is why this is a function rather
 * than an inline `??` chain:
 *
 *   1. moved OUT of Compliance  -> cleared. A Technical course printing
 *      "Renews every 12 mo" is a lie the card would tell forever.
 *   2. field omitted            -> left alone (the settings form never sends it).
 *   3. field sent               -> taken, but only if the course is compliance.
 */
function nextExpiryMonths(
  dto: { category?: string | null; expiry_months?: number | null },
  existing: { category: string | null; expiryMonths: number | null },
): number | null {
  const category = dto.category === undefined ? existing.category : dto.category;
  if (category !== COMPLIANCE_CATEGORY) return null;
  return dto.expiry_months === undefined
    ? existing.expiryMonths
    : (dto.expiry_months ?? null);
}
