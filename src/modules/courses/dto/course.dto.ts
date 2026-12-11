import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Max,
  Min,
  Matches,
  MinLength,
} from 'class-validator';

import {
  DESCRIPTION_MAX_LENGTH,
  DESCRIPTION_TOO_LONG,
} from '@/common/content-limits';
import { SEAT_LIMIT_MAX } from '@/common/course-availability';
import { COURSE_CATEGORIES, RENEWAL_MONTHS } from '@/common/course-taxonomy';
import { LESSON_CONTENT_KEYS } from '@/common/lesson-content';
import { TEXT_BODY_MAX_LENGTH } from '@/common/lesson-html';
import { COMPLETION_METHODS } from '@/common/lesson-completion';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

const nullable = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Like `nullable`, but an absent value stays absent instead of becoming null,
 * so a caller that did not mention the field can be told apart from one that
 * asked to clear it.
 */
const keepUndefined = ({ value }: { value: unknown }) => {
  if (value === undefined) return undefined;
  return nullable({ value });
};

export const LEARNING_OBJECTIVES_MAX = 10;
export const LEARNING_OBJECTIVE_MAX_LENGTH = 200;

/** null clears; strings are trimmed and blanks dropped; anything else is left for the validators. */
const objectivesList = ({ value }: { value: unknown }) => {
  if (value === undefined) return undefined;
  if (value === null) return [];
  if (!Array.isArray(value)) return value;
  return value
    .map((v) => (typeof v === 'string' ? v.trim() : v))
    .filter((v) => v !== '');
};

export class CourseDto {
  @IsString()
  @MinLength(1, { message: 'name is required' })
  @Transform(trim)
  name!: string;

  @IsOptional()
  @MaxLength(DESCRIPTION_MAX_LENGTH, { message: DESCRIPTION_TOO_LONG })
  @Transform(nullable)
  description?: string | null;

  /**
   * Three distinct meanings, and the DTO has to preserve all three — which is
   * why this does NOT use `nullable` like the field above it:
   *
   *   absent  → leave the course's current picture alone
   *   null    → remove it, fall back to the generated artwork
   *   string  → set it
   *
   * `nullable` collapses the first two into null, and with it every edit that
   * did not resend the thumbnail silently cleared it — renaming a course
   * removed its picture. `keepUndefined` maps "" to null (an emptied field is
   * a removal) and leaves undefined as undefined.
   */
  @IsOptional() @Transform(keepUndefined) thumbnail_url?: string | null;
  @IsOptional() @IsBoolean() is_active?: boolean;

  /** Closed list — the library colours and filters by it (course-taxonomy.ts). */
  @IsOptional()
  @Transform(nullable)
  @IsIn(COURSE_CATEGORIES, {
    message: `category must be one of: ${COURSE_CATEGORIES.join(', ')}`,
  })
  category?: string | null;

  /**
   * Setting this on a Compliance course is redundant but harmless: the service
   * does not read it for that category, because `isMandatory()` already
   * returns true. Unsetting it there is likewise ignored, which is the point —
   * a compliance course cannot be made optional by unticking a box.
   */
  @IsOptional() @IsBoolean() is_mandatory?: boolean;

  /**
   * Whole months, from a fixed set. A free integer invites 1 (not a training
   * programme) and 999 (not a renewal). Null clears it.
   */
  @IsOptional()
  @IsIn([...RENEWAL_MONTHS, null], {
    message: `expiry_months must be one of: ${RENEWAL_MONTHS.join(', ')}`,
  })
  expiry_months?: number | null;

  /**
   * Free text, comma-separated. Deliberately NOT a closed list: nothing
   * filters or branches on a tag, so a typo costs a missed search hit and
   * nothing else — which is the test for when free text is safe.
   */
  @IsOptional() @MaxLength(300) @Transform(nullable) tags?: string | null;

  /**
   * Does this course ask the learner for feedback? (0034)
   *
   * Omitted means "leave it alone", like every other field on this DTO — the
   * settings form does not send it, and a rename must not silently switch a
   * course's survey off.
   */
  @IsOptional() @IsBoolean() feedback_enabled?: boolean;

  /**
   * An explicit feedback template, overriding the one the CATEGORY implies.
   * Null clears the override and returns the course to its category default,
   * which is a working state — so `nullable` is right here, unlike on
   * `thumbnail_url` where a collapsed empty string destroyed a file.
   */
  @IsOptional()
  @Transform(nullable)
  @IsInt({ message: 'feedback_template_id must be a template id' })
  feedback_template_id?: number | null;

  /**
   * May a learner add themselves to this course from the Course Catalogue?
   * (0035)
   *
   * Omitted means "leave it alone", like every other field here. A course
   * that is open to self-enrolment can still be assigned by an admin — the
   * two are additive, which is why this is a flag and not a mode.
   */
  @IsOptional() @IsBoolean() self_enrol?: boolean;

  /**
   * Does completing the course issue a certificate? (0105)
   *
   * Omitted means "leave it alone" on update and `true` on create — the
   * behaviour of every course before the flag existed. False still completes
   * the course (hours, points, skills, paths, the notification); only the
   * certificate is skipped.
   */
  @IsOptional() @IsBoolean() certificate_enabled?: boolean;

  /**
   * Up to ten short objectives shown on the learner's course page (0105).
   * Trimmed, blanks dropped; `null` or `[]` clears them; omitted leaves them.
   */
  @IsOptional()
  @Transform(objectivesList)
  @IsArray({ message: 'learning_objectives must be a list of short texts' })
  @ArrayMaxSize(LEARNING_OBJECTIVES_MAX, {
    message: `learning_objectives can hold at most ${LEARNING_OBJECTIVES_MAX} items`,
  })
  @IsString({ each: true, message: 'each learning objective must be text' })
  @MaxLength(LEARNING_OBJECTIVE_MAX_LENGTH, {
    each: true,
    message: `each learning objective must be at most ${LEARNING_OBJECTIVE_MAX_LENGTH} characters`,
  })
  learning_objectives?: string[];

  /**
   * Custom completion rule (0108), or null for the default rule. Its shape is
   * validated by the service (`common/completion-rule.ts`), which answers 422
   * naming what is wrong. Omitted on update leaves it alone.
   */
  @IsOptional()
  @IsObject({ message: 'completion_rule must be an object or null' })
  completion_rule?: Record<string, unknown> | null;

  /*
   * Availability (0112, specs/course-availability.md). Each one: omitted on
   * update keeps the stored value, null (or '') clears it. The service
   * checks the window order and answers 422.
   */
  /** First India day a learner may enrol (inclusive). */
  @IsOptional()
  @Transform(keepUndefined)
  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'available_from must be a date (YYYY-MM-DD)',
  })
  available_from?: string | null;

  /** Last India day a learner may enrol (inclusive). */
  @IsOptional()
  @Transform(keepUndefined)
  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'available_until must be a date (YYYY-MM-DD)',
  })
  available_until?: string | null;

  /** A catalogue enrolment becomes a request an admin approves. */
  @IsOptional() @IsBoolean() enrolment_requires_approval?: boolean;

  /** Null = no limit. Completed learners keep their seats. */
  @IsOptional()
  @IsInt({ message: 'seat_limit must be a whole number' })
  @Min(1, { message: 'seat_limit must be at least 1' })
  @Max(SEAT_LIMIT_MAX, { message: `seat_limit can be at most ${SEAT_LIMIT_MAX}` })
  seat_limit?: number | null;
}

/** GET /admin/courses/:id/enrolment-requests — which requests to list. */
export class EnrolmentRequestListQueryDto {
  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected', 'all'], {
    message: 'status must be pending, approved, rejected or all',
  })
  status?: 'pending' | 'approved' | 'rejected' | 'all';
}

/** POST .../enrolment-requests/:id/approve — an optional due date for the new assignment. */
export class ApproveEnrolmentRequestDto {
  @IsOptional()
  @Transform(keepUndefined)
  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'due_date must be a date (YYYY-MM-DD)',
  })
  due_date?: string | null;
}

/** POST .../enrolment-requests/:id/reject — an optional reason the learner is shown. */
export class RejectEnrolmentRequestDto {
  @IsOptional()
  @Transform(keepUndefined)
  @IsString({ message: 'reason must be text' })
  @MaxLength(500, { message: 'reason can be at most 500 characters' })
  reason?: string | null;
}

/** Which courses the admin library is asking for. */
export class CourseListQueryDto {
  /**
   * `true` swaps the list to the archive. Archived courses are excluded by
   * default rather than mixed in and filtered client-side — an archived course
   * appearing in the picker that assigns learning is the thing archiving is
   * for.
   */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  archived?: boolean;
}

/** Bulk publish / unpublish / archive / restore over selected courses. */
export class BulkCourseActionDto {
  @IsIn(['publish', 'unpublish', 'archive', 'restore'], {
    message: 'action must be publish, unpublish, archive or restore',
  })
  action!: 'publish' | 'unpublish' | 'archive' | 'restore';

  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one course' })
  @IsInt({ each: true })
  course_ids!: number[];
}

export class ModuleDto {
  @IsString()
  @MinLength(1, { message: 'title is required' })
  @Transform(trim)
  title!: string;

  @IsOptional()
  @MaxLength(DESCRIPTION_MAX_LENGTH, { message: DESCRIPTION_TOO_LONG })
  @Transform(nullable)
  description?: string | null;
  @IsOptional() @IsBoolean() is_active?: boolean;

  /** Position within the course. Omitted on edit means "leave where it is". */
  @IsOptional() @IsInt() @Min(0) sort_order?: number;
}

export class CreateLessonDto {
  @IsString()
  @MinLength(1, { message: 'title is required' })
  @Transform(trim)
  title!: string;

  @IsOptional()
  @MaxLength(DESCRIPTION_MAX_LENGTH, { message: DESCRIPTION_TOO_LONG })
  @Transform(nullable)
  description?: string | null;
  /**
   * Closed list (`common/lesson-content.ts`). Each type carries its own
   * upload and duration rule, so a value outside the list has no rule and
   * would skip validation entirely.
   */
  @IsOptional()
  @IsIn(LESSON_CONTENT_KEYS, {
    message: `content_type must be one of: ${LESSON_CONTENT_KEYS.join(', ')}`,
  })
  content_type?: string;

  /**
   * Optional on create. Omitted means STAGED — authored but not yet placed in
   * a module, so invisible to learners and counting for nothing until linked.
   */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) module_id?: number | null;

  @IsOptional() @Transform(nullable) content_url?: string | null;
  @IsOptional() @IsInt() scorm_package_id?: number | null;
  @IsOptional() @IsInt() duration_minutes?: number | null;

  /**
   * The body of a `text` lesson (0106). Sanitised by the service before it is
   * stored; ignored (and cleared) for every other type. On update, omitted
   * means "leave it alone".
   */
  @IsOptional()
  @Transform(keepUndefined)
  @IsString({ message: 'body_html must be text' })
  @MaxLength(TEXT_BODY_MAX_LENGTH, { message: `body_html must be at most ${TEXT_BODY_MAX_LENGTH} characters` })
  body_html?: string | null;

  /**
   * How the lesson counts as complete (0107). Null = the type's default
   * (today's behaviour). Which methods a type allows, and the threshold each
   * needs, is checked by the service against the merged lesson
   * (`common/lesson-completion.ts`). On update, omitted means "leave it".
   */
  @IsOptional()
  @IsIn([...COMPLETION_METHODS, null], {
    message: `completion_method must be one of: ${COMPLETION_METHODS.join(', ')}`,
  })
  completion_method?: string | null;

  /** Percent for viewed_percent (1-100), minutes for time_spent (1-600). */
  @IsOptional()
  @IsInt({ message: 'completion_threshold must be a whole number' })
  completion_threshold?: number | null;

  /**
   * The primary document, when this lesson IS a document and it was uploaded.
   * The key comes from `POST /admin/media/document/presign`; the service
   * proves the object exists in storage before recording it. A document that
   * is linked instead of uploaded uses `content_url` and leaves these null.
   */
  @IsOptional() @Transform(nullable) document_key?: string | null;
  @IsOptional() @Transform(nullable) @MaxLength(255) document_name?: string | null;
  @IsOptional() @Transform(nullable) @MaxLength(255) document_mime?: string | null;

  /**
   * An uploaded video, attached by the SAVE rather than by a later confirm.
   *
   * `POST /admin/lessons/:id/video/confirm` still exists and still works —
   * it is how a video is swapped on a lesson that already exists. This field
   * is what lets a video lesson be CREATED with its video, which it could
   * not be: the create ran `assertLessonContent` with no video key, so a new
   * video lesson always demanded a URL and a genuine upload was refused with
   * "Upload a video or provide a link to one" right after it succeeded.
   *
   * The key is proven to exist in storage, and to sit under a prefix this
   * lesson may claim, before the row records it (`verifyUploadedVideo`).
   */
  @IsOptional() @Transform(nullable) video_key?: string | null;
  @IsOptional() @IsInt() video_duration_seconds?: number | null;
  @IsOptional() @IsInt() sort_order?: number;
  @IsOptional() @IsBoolean() is_preview?: boolean;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

/**
 * Every field optional: the lesson editor sends partial updates, and an absent
 * key must leave the stored value untouched rather than null it out.
 */
export class UpdateLessonDto {
  @IsOptional()
  @IsString()
  @MinLength(1, { message: 'title is required' })
  @Transform(trim)
  title?: string;

  @IsOptional()
  @MaxLength(DESCRIPTION_MAX_LENGTH, { message: DESCRIPTION_TOO_LONG })
  @Transform(nullable)
  description?: string | null;
  @IsOptional() @IsString() content_type?: string;
  @IsOptional() @Transform(nullable) content_url?: string | null;
  @IsOptional() @IsInt() scorm_package_id?: number | null;
  @IsOptional() @IsInt() duration_minutes?: number | null;

  /**
   * The body of a `text` lesson (0106). Sanitised by the service before it is
   * stored; ignored (and cleared) for every other type. On update, omitted
   * means "leave it alone".
   */
  @IsOptional()
  @Transform(keepUndefined)
  @IsString({ message: 'body_html must be text' })
  @MaxLength(TEXT_BODY_MAX_LENGTH, { message: `body_html must be at most ${TEXT_BODY_MAX_LENGTH} characters` })
  body_html?: string | null;

  /**
   * How the lesson counts as complete (0107). Null = the type's default
   * (today's behaviour). Which methods a type allows, and the threshold each
   * needs, is checked by the service against the merged lesson
   * (`common/lesson-completion.ts`). On update, omitted means "leave it".
   */
  @IsOptional()
  @IsIn([...COMPLETION_METHODS, null], {
    message: `completion_method must be one of: ${COMPLETION_METHODS.join(', ')}`,
  })
  completion_method?: string | null;

  /** Percent for viewed_percent (1-100), minutes for time_spent (1-600). */
  @IsOptional()
  @IsInt({ message: 'completion_threshold must be a whole number' })
  completion_threshold?: number | null;

  /**
   * The primary document, when this lesson IS a document and it was uploaded.
   * The key comes from `POST /admin/media/document/presign`; the service
   * proves the object exists in storage before recording it. A document that
   * is linked instead of uploaded uses `content_url` and leaves these null.
   */
  @IsOptional() @Transform(nullable) document_key?: string | null;
  @IsOptional() @Transform(nullable) @MaxLength(255) document_name?: string | null;
  @IsOptional() @Transform(nullable) @MaxLength(255) document_mime?: string | null;

  /**
   * An uploaded video, attached by the SAVE rather than by a later confirm.
   *
   * `POST /admin/lessons/:id/video/confirm` still exists and still works —
   * it is how a video is swapped on a lesson that already exists. This field
   * is what lets a video lesson be CREATED with its video, which it could
   * not be: the create ran `assertLessonContent` with no video key, so a new
   * video lesson always demanded a URL and a genuine upload was refused with
   * "Upload a video or provide a link to one" right after it succeeded.
   *
   * The key is proven to exist in storage, and to sit under a prefix this
   * lesson may claim, before the row records it (`verifyUploadedVideo`).
   */
  @IsOptional() @Transform(nullable) video_key?: string | null;
  @IsOptional() @IsInt() video_duration_seconds?: number | null;
  @IsOptional() @IsInt() sort_order?: number;
  @IsOptional() @IsBoolean() is_preview?: boolean;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

/** YYYY-MM-DD, a real month and day. */
export const DUE_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export class BulkAssignmentDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one learner' })
  @IsInt({ each: true, message: 'user_ids must be integers' })
  user_ids!: number[];

  /** Required (owner 2026-12-08): every due date is L&D's, chosen when assigning. */
  @IsString({ message: 'Choose a due date' })
  @Matches(DUE_DATE_RE, { message: 'due_date must be a date (YYYY-MM-DD)' })
  due_date!: string;
}

export class CreateAssignmentDto {
  @IsInt({ message: 'user_id must be an integer' })
  user_id!: number;

  /** Required (owner 2026-12-08); on an existing assignment it changes the date. */
  @IsString({ message: 'Choose a due date' })
  @Matches(DUE_DATE_RE, { message: 'due_date must be a date (YYYY-MM-DD)' })
  due_date!: string;
}

/** pdf | ppt | doc | xls | link | other — the icon and label, nothing more. */
export const RESOURCE_TYPES = ['pdf', 'ppt', 'doc', 'xls', 'link', 'other'] as const;

/**
 * Supporting material on a lesson: an uploaded file or an external link.
 *
 * `source` decides which of the two halves must be present, and the service
 * enforces that — a row with neither a key nor a URL points at nothing, and a
 * row with both is ambiguous about which one the learner should get.
 */
export class CreateResourceDto {
  @IsString()
  @MinLength(1, { message: 'title is required' })
  @MaxLength(255)
  @Transform(trim)
  title!: string;

  @IsIn(['upload', 'link'], { message: 'source must be upload or link' })
  source!: 'upload' | 'link';

  /** Present when source is `upload` — the presigned key the browser PUT to. */
  @IsOptional() @Transform(nullable) @MaxLength(512) file_key?: string | null;
  @IsOptional() @Transform(nullable) @MaxLength(255) file_name?: string | null;
  @IsOptional() @Transform(nullable) @MaxLength(255) mime_type?: string | null;

  /** Present when source is `link`. */
  @IsOptional() @Transform(nullable) @MaxLength(2048) url?: string | null;

  @IsOptional()
  @IsIn(RESOURCE_TYPES as unknown as string[], {
    message: `resource_type must be one of: ${RESOURCE_TYPES.join(', ')}`,
  })
  resource_type?: string;

  @IsOptional() @IsInt() @Min(0) sort_order?: number;
}

/** Move a lesson into a module, or back to staged. */
export class LinkLessonDto {
  /**
   * `null` unlinks — back to staged. Nullable rather than optional so
   * "unlink" is an explicit instruction and not the absence of one.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'module_id must be an integer or null' })
  @Min(1)
  module_id!: number | null;
}
