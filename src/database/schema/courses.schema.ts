import {
  date,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { scormPackages } from './scorm.schema';

/** `is_active`: 0 = draft (admin-only), 1 = published (visible to learners). */
export const courses = pgTable(
  'courses',
  {
    id: serial('id').primaryKey(),
    /**
     * The owner: a real org, or the platform org for global content (§3.4).
     */
    organizationId: integer('organization_id').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    thumbnailUrl: text('thumbnail_url'),
    isActive: integer('is_active').notNull().default(1),
    /**
     * One of `COURSE_CATEGORIES` (`common/course-taxonomy.ts`), or null for a
     * course nobody has filed yet. Closed by the DTO, free text in Postgres —
     * the category set is a product decision that must not need a migration.
     */
    category: text('category'),
    /**
     * "Everyone must do this." A compliance course counts as mandatory
     * whether or not this is set — that implication lives in `isMandatory()`,
     * never in a second copy of the rule at a call site.
     */
    isMandatory: integer('is_mandatory').notNull().default(0),
    /**
     * Renewal cadence in months; null means it does not expire. RECORDED
     * ONLY — nothing ages a completion out yet. See the migration.
     */
    expiryMonths: integer('expiry_months'),
    /** Comma-separated free text, for search. Nothing branches on a tag. */
    tags: text('tags'),
    /**
     * Archive — a third state, orthogonal to published/draft, which is why it
     * is not a value of `isActive`. Null means active. An archived course
     * keeps its publish state so restoring returns it to what it was.
     */
    archivedAt: timestamp('archived_at', { mode: 'string', withTimezone: true }),
    /**
     * Set when this course IS a live/offline session rather than a catalog
     * course: the session's companion training, holding one lesson of
     * `content_type = 'session'`.
     *
     * Declared without `.references()` on purpose — sessions.schema.ts already
     * imports this file for `courses`, and adding the reverse reference here
     * would make the two modules circular. The foreign key (and its
     * ON DELETE CASCADE, which is what tears a training down with its session)
     * lives in migration 0005.
     */
    sessionId: integer('session_id'),
    /**
     * Does this course ask the learner for feedback when they finish? (0034)
     *
     * Two columns rather than one nullable id, because "off" and "which
     * form" are different questions. Feedback is NEVER part of completion —
     * a learner who ignores it still earns the hours and the certificate.
     */
    feedbackEnabled: integer('feedback_enabled').notNull().default(1),
    /**
     * An explicit template, overriding the one the CATEGORY implies. Null is
     * the default and means "follow the category" (Technical -> technical,
     * Compliance -> compliance, everything else -> standard), which is why no
     * existing course needed a backfill.
     *
     * Declared without `.references()` for the same reason `sessionId` is:
     * `course-feedback.schema.ts` already imports this file for `courses`,
     * and the reverse reference here would make the two circular. The foreign
     * key and its ON DELETE SET NULL live in migration 0034.
     */
    feedbackTemplateId: integer('feedback_template_id'),
    /**
     * May a learner add themselves to this course? (0035)
     *
     * Additive, never exclusive: an admin can still assign a self-enrol
     * course to a department, and both routes write the same
     * `user_course_assignments` row. That is why this is a flag and not a
     * mode like `sessions.enroll_mode` — a session has seats that one side
     * or the other must own, and a course does not.
     *
     * A row a learner created for themselves is the one whose `assigned_by`
     * equals its `user_id`; no second column records it.
     */
    selfEnrol: integer('self_enrol').notNull().default(0),
    /**
     * Set when this course IS one learner's approved EXTERNAL certification
     * rather than a library entry (0036) — the same marker role
     * `sessionId` plays for a session's companion training.
     *
     * Anywhere a session training is excluded from a list an admin or a
     * learner browses, this is excluded beside it: it is one person's
     * record of training done elsewhere, and it can be neither published,
     * assigned, archived nor edited.
     *
     * Declared without `.references()` because
     * `external-certifications.schema.ts` imports this file; the foreign key
     * lives in migration 0036.
     */
    externalCertificationId: integer('external_certification_id'),
    /**
     * Set on the companion course an xAPI completion creates (0090), the same
     * role `externalCertificationId` plays for an approved external
     * certification. Excluded beside it everywhere a course is listed, and
     * also from My Courses: these appear under their own External
     * completions tab. Bare for the same circular-import reason; the foreign
     * key lives in migration 0090.
     */
    xapiCompletionId: integer('xapi_completion_id'),
    /**
     * Non-sequential PUBLIC id for URLs (/my-courses/:publicId), so a browser
     * URL never exposes the sequential primary key. Internal joins and tenancy
     * predicates still run on `id`; this is only how the outside world names a
     * course. Nullable for now — migration 0046 adds it with a DEFAULT and
     * backfills; a later migration sets NOT NULL once every read/write uses it.
     */
    publicId: uuid('public_id').defaultRandom(),
    /**
     * Does completing this course issue a certificate? (0105) 1 by default —
     * every course did before the column existed. 0 still completes the
     * course everywhere; only the certificate is skipped.
     */
    certificateEnabled: integer('certificate_enabled').notNull().default(1),
    /** Short strings shown on the learner's course page (0105). Max 10 x 200. */
    learningObjectives: jsonb('learning_objectives').$type<string[]>().notNull().default([]),
    /**
     * Custom completion rule (0108), validated by `common/completion-rule.ts`.
     * Null = the default rule (all lessons, every active assessment passed).
     */
    completionRule: jsonb('completion_rule').$type<Record<string, unknown> | null>(),
    /**
     * Availability (0112, specs/course-availability.md). An enrolment window
     * in India calendar days, both ends inclusive and nullable; it governs
     * ENROLMENT only, never access for somebody who already holds the course.
     */
    availableFrom: date('available_from', { mode: 'string' }),
    availableUntil: date('available_until', { mode: 'string' }),
    /** 1 = a catalogue enrolment becomes a pending request (0112). */
    enrolmentRequiresApproval: integer('enrolment_requires_approval').notNull().default(0),
    /** Null = no limit. Counted per tenant; completed learners keep their seat (0112). */
    seatLimit: integer('seat_limit'),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_courses_active').on(table.isActive),
    uniqueIndex('courses_public_id_key').on(table.publicId),
    // One training course per session, and the lookup for "is this course a
    // session training?" that the admin list and certificate guard both make.
    uniqueIndex('courses_session_unique').on(table.sessionId),
    // Catalogue reads filter by org (or org + platform) and active status —
    // this is the composite from spec §3.7.
    index('idx_courses_org_active').on(table.organizationId, table.isActive),
    // The library's default read: this org's courses that are not archived.
    index('idx_courses_org_archived').on(table.organizationId, table.archivedAt),
    index('idx_courses_org_category').on(table.organizationId, table.category),
  ],
);

export const courseModules = pgTable(
  'course_modules',
  {
    id: serial('id').primaryKey(),
    /** Content: the owning course's org. */
    organizationId: integer('organization_id').notNull(),
    courseId: integer('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    sortOrder: integer('sort_order').notNull().default(0),
    isActive: integer('is_active').notNull().default(1),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_course_modules_course').on(table.courseId, table.isActive),
  ],
);

export const lessons = pgTable(
  'lessons',
  {
    id: serial('id').primaryKey(),
    /** Content: the owning course's org. */
    organizationId: integer('organization_id').notNull(),
    /**
     * NULLABLE since 0020. Null means STAGED: authored but not yet placed in
     * the course, so invisible to learners and counting for nothing — see the
     * migration, which explains why that is what keeps ~89 existing queries
     * correct without a rewrite.
     */
    moduleId: integer('module_id')
      // SET NULL, not cascade: deleting a module must unlink its lessons, not
      // destroy them. See migration 0020.
      .references(() => courseModules.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    description: text('description'),
    /**
     * `video` | `scorm` | `document` | `quiz` | `session` | `external`.
     *
     * A `document` lesson's file is either uploaded (documentKey) or linked
     * (contentUrl) — the same two options every supporting resource has.
     */
    /**
     * The lesson's course, ALWAYS set. A lesson used to reach its course only
     * through its module, so it could not exist without one — this column is
     * what lets a lesson be authored first and arranged into a module after
     * (migration 0020).
     */
    courseId: integer('course_id').notNull(),
    contentType: text('content_type').notNull().default('video'),
    contentUrl: text('content_url'),
    // R2 object keys, not URLs — playback links are presigned per request.
    videoKey: text('video_key'),
    captionKey: text('caption_key'),
    /** Real length of the uploaded file, read from its metadata on upload. */
    videoDurationSeconds: integer('video_duration_seconds'),
    /**
     * The primary document, when the lesson IS a document and it was uploaded
     * rather than linked. An R2 object key, never a URL — playback and download
     * links are presigned per request, same as video.
     */
    documentKey: text('document_key'),
    documentName: text('document_name'),
    documentMime: text('document_mime'),
    documentSizeBytes: integer('document_size_bytes'),
    /**
     * The lesson's stated length. Read from the file for an uploaded video,
     * from the manifest for SCORM when it declares one, and typed by the admin
     * for documents — which have no runtime to read. This is what learning
     * hours credits for everything except video and SCORM, which report their
     * own measured time instead (§10.4).
     */
    durationMinutes: integer('duration_minutes'),
    /**
     * The body of a `text` lesson (0106): HTML sanitised on write
     * (`common/lesson-html.ts`). Null for every other type.
     */
    bodyHtml: text('body_html'),
    /**
     * How the lesson counts as complete (0107): null = the type's default
     * (today's behaviour); see `common/lesson-completion.ts`.
     */
    completionMethod: text('completion_method'),
    /** Percent (viewed_percent) or minutes (time_spent); null otherwise. */
    completionThreshold: integer('completion_threshold'),
    sortOrder: integer('sort_order').notNull().default(0),
    isPreview: integer('is_preview').notNull().default(0),
    isActive: integer('is_active').notNull().default(1),
    scormPackageId: integer('scorm_package_id').references(
      () => scormPackages.id,
      { onDelete: 'set null' },
    ),
    /** Non-sequential PUBLIC id for URLs (see courses.publicId). 0046. */
    publicId: uuid('public_id').defaultRandom(),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_lessons_module').on(table.moduleId, table.isActive),
    uniqueIndex('lessons_public_id_key').on(table.publicId),
    // Joined by ScormRepository.hasAccess, findAccessiblePackage and the
    // content middleware's entitlement UNION — the last of which runs on every
    // package launch (§7.4).
    index('idx_lessons_scorm_package').on(table.scormPackageId),
  ],
);

/**
 * Supporting material hanging off a lesson: slides, a handout, a spec, a link
 * to something external. Reference material, not content to be completed — a
 * resource carries no duration and never reaches learning hours, so there is
 * still exactly one number per lesson that counts.
 *
 * `source` says which half of the row is live: `upload` fills fileKey/fileName/
 * mimeType/fileSizeBytes, `link` fills url.
 */
export const lessonResources = pgTable(
  'lesson_resources',
  {
    id: serial('id').primaryKey(),
    /** Content: the owning course's org. */
    organizationId: integer('organization_id').notNull(),
    lessonId: integer('lesson_id')
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    /** pdf | ppt | doc | xls | link | other — drives the icon, nothing else. */
    resourceType: text('resource_type').notNull().default('other'),
    source: text('source', { enum: ['upload', 'link'] }).notNull(),
    fileKey: text('file_key'),
    fileName: text('file_name'),
    fileSizeBytes: integer('file_size_bytes'),
    mimeType: text('mime_type'),
    url: text('url'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_lesson_resources_org_lesson').on(table.organizationId, table.lessonId),
    // Always read for one lesson, in display order.
    index('idx_lesson_resources_lesson').on(table.lessonId, table.sortOrder),
  ],
);

/**
 * Course-wide files (0110): `lesson_resources`' shape, attached to a course.
 * Content — `organizationId` is the owning course's org, enforced by the
 * composite FK `(organization_id, course_id) -> courses (organization_id, id)`.
 */
export const courseResources = pgTable(
  'course_resources',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull(),
    courseId: integer('course_id').notNull(),
    title: text('title').notNull(),
    /** pdf | ppt | doc | xls | link | other — drives the icon, nothing else. */
    resourceType: text('resource_type').notNull().default('other'),
    source: text('source', { enum: ['upload', 'link'] }).notNull(),
    fileKey: text('file_key'),
    fileName: text('file_name'),
    fileSizeBytes: integer('file_size_bytes'),
    mimeType: text('mime_type'),
    url: text('url'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_course_resources_org_course').on(
      table.organizationId,
      table.courseId,
      table.sortOrder,
    ),
  ],
);

export type CourseRow = typeof courses.$inferSelect;
export type CourseModuleRow = typeof courseModules.$inferSelect;
export type LessonRow = typeof lessons.$inferSelect;
export type LessonResourceRow = typeof lessonResources.$inferSelect;
export type CourseResourceRow = typeof courseResources.$inferSelect;
