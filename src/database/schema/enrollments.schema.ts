import { boolean, index, integer, pgTable, serial, text, timestamp, unique } from 'drizzle-orm/pg-core';

import { courses, lessons } from './courses.schema';
import { journeys } from './journeys.schema';
import { users } from './users.schema';

/** Admin -> learner course assignment. One row per learner per course. */
export const userCourseAssignments = pgTable(
  'user_course_assignments',
  {
    id: serial('id').primaryKey(),
    /** Activity: the assigned user's org. */
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    courseId: integer('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    assignedBy: integer('assigned_by').references(() => users.id),
    assignedAt: timestamp('assigned_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    dueDate: text('due_date'),
    /**
     * NULL means an admin assigned this course directly. A value means the
     * row exists only because that journey assigned it, and is what makes the
     * owner's sequential-gating rule work: a direct assignment (NULL) is
     * always open, one carrying a journey id is gated by that journey's order
     * (`specs/learning-journeys.md` §3.5, §4.3). Assigning a journey never
     * overwrites an existing row, so a pre-existing direct assignment keeps
     * its NULL.
     */
    sourceJourneyId: integer('source_journey_id').references(
      () => journeys.id,
      { onDelete: 'set null' },
    ),
  },
  (table) => [
    unique('user_course_assignments_user_course_unique').on(
      table.userId,
      table.courseId,
    ),
    index('idx_assignments_course').on(table.courseId),
    index('idx_uca_org_user').on(table.organizationId, table.userId),
  ],
);

/** Idempotent lesson completion. Progress % is derived from this table. */
export const userLessonCompletions = pgTable(
  'user_lesson_completions',
  {
    id: serial('id').primaryKey(),
    /** Activity: the completing user's org. */
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lessonId: integer('lesson_id')
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    completedAt: timestamp('completed_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('user_lesson_completions_user_lesson_unique').on(
      table.userId,
      table.lessonId,
    ),
    index('idx_completions_lesson').on(table.lessonId),
    index('idx_ulc_org_user').on(table.organizationId, table.userId),
    // 0101: the window narrowing in LearningHoursRepository.lessonSource.
    index('idx_ulc_org_completed_at').on(table.organizationId, table.completedAt),
  ],
);

export type UserCourseAssignmentRow = typeof userCourseAssignments.$inferSelect;
export type UserLessonCompletionRow = typeof userLessonCompletions.$inferSelect;

/**
 * Measured watch time for an uploaded video lesson.
 *
 * The counterpart to `scormTracking` for video: SCORM reports its own time, and
 * this is how video reports its own. `watchedSeconds` is the furthest position
 * reached rather than a sum of playing time, so a replay cannot inflate it and
 * the seek guard in the player makes skipping unable to.
 */
export const lessonVideoProgress = pgTable(
  'lesson_video_progress',
  {
    id: serial('id').primaryKey(),
    /** Activity: the watching user's org. */
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lessonId: integer('lesson_id')
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    /** Monotonic — only ever raised. */
    watchedSeconds: integer('watched_seconds').notNull().default(0),
    /** Resume point. Free to move backwards. */
    lastPositionSeconds: integer('last_position_seconds').notNull().default(0),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_video_progress_org_user').on(table.organizationId, table.userId),
    // 0101: the window narrowing in LearningHoursRepository.lessonSource.
    index('idx_video_progress_org_updated_at').on(table.organizationId, table.updatedAt),
    unique('lesson_video_progress_user_lesson_unique').on(
      table.userId,
      table.lessonId,
    ),
    index('idx_video_progress_lesson').on(table.lessonId),
  ],
);

export type LessonVideoProgressRow = typeof lessonVideoProgress.$inferSelect;

/**
 * When a learner first opened a lesson (0107) — the clock a `time_spent`
 * completion method reads for a lesson with no measured runtime. Activity:
 * the learner's org. Written once, on the learner's lesson read.
 */
export const lessonViews = pgTable(
  'lesson_views',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lessonId: integer('lesson_id')
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    firstOpenedAt: timestamp('first_opened_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('lesson_views_user_lesson_unique').on(table.userId, table.lessonId),
    index('idx_lesson_views_lesson').on(table.lessonId),
  ],
);

/**
 * A learner's course completion, recorded once (0108). See the migration:
 * the exactly-once guard for "Course completed" when the certificate is off,
 * and — with `byRule` — the record every completion reader honours for a
 * course with a custom completion rule, so a rule change never revokes one.
 */
export const courseCompletions = pgTable(
  'course_completions',
  {
    id: serial('id').primaryKey(),
    /** Activity: the learner's org. */
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    courseId: integer('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    completedAt: timestamp('completed_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    byRule: boolean('by_rule').notNull().default(false),
  },
  (table) => [
    unique('course_completions_org_user_course_unique').on(table.organizationId, table.userId, table.courseId),
    index('idx_course_completions_course_user').on(table.courseId, table.userId),
  ],
);

/**
 * A learner's request to join a course that needs approval (0112). Activity:
 * the learner's org. At most one `pending` row per learner per course (partial
 * unique index in the migration); decided rows stay as history.
 */
export const courseEnrolmentRequests = pgTable(
  'course_enrolment_requests',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull(),
    courseId: integer('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** `pending` | `approved` | `rejected` (CHECK in the migration). */
    status: text('status').notNull().default('pending'),
    requestedAt: timestamp('requested_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp('decided_at', { mode: 'string', withTimezone: true }),
    decidedBy: integer('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decisionReason: text('decision_reason'),
  },
  (table) => [
    index('idx_course_enrolment_requests_org_course').on(
      table.organizationId,
      table.courseId,
      table.status,
      table.requestedAt,
    ),
  ],
);

export type CourseEnrolmentRequestRow = typeof courseEnrolmentRequests.$inferSelect;
