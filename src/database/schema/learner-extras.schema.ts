import {
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { communityPosts, communityReplies } from './community.schema';
import { courses, lessons } from './courses.schema';
import { organizations } from './organizations.schema';
import { users } from './users.schema';

/**
 * Learner audit features (2026-12-14, migrations 0128-0131). Reference only:
 * the migrations are the source of truth, these keep the schema in step.
 */

/** A learner's private note on a lesson (0128). No admin route reads it. */
export const lessonNotes = pgTable(
  'lesson_notes',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lessonId: integer('lesson_id')
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    /** 1..4000 characters. */
    body: text('body').notNull(),
    /** Where in a video the note was taken, if anywhere. */
    videoSeconds: integer('video_seconds'),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_lesson_notes_user_lesson').on(table.organizationId, table.userId, table.lessonId, table.createdAt),
  ],
);

/** A catalogue course a learner saved for later (0129). */
export const savedCourses = pgTable(
  'saved_courses',
  {
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    courseId: integer('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    savedAt: timestamp('saved_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.courseId] }),
    index('idx_saved_courses_org_user').on(table.organizationId, table.userId, table.savedAt),
  ],
);

/** Learning done elsewhere, self-reported; counts as learning time (0130). */
export const externalLearning = pgTable(
  'external_learning',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    /** course | book | article | video | podcast | event | other */
    kind: text('kind').notNull(),
    provider: text('provider'),
    url: text('url'),
    /** 5..480 */
    minutes: integer('minutes').notNull(),
    /** India day; never in the future, at most 365 days back. */
    completedOn: date('completed_on', { mode: 'string' }).notNull(),
    note: text('note'),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_external_learning_org_user').on(table.organizationId, table.userId, table.completedOn),
    index('idx_external_learning_org_day').on(table.organizationId, table.completedOn),
  ],
);

/**
 * A report of a community post or reply (0131). One OPEN report per person
 * per target: partial unique indexes declared in the migration only.
 */
export const communityReports = pgTable(
  'community_reports',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    postId: integer('post_id')
      .notNull()
      .references(() => communityPosts.id, { onDelete: 'cascade' }),
    replyId: integer('reply_id').references(() => communityReplies.id, { onDelete: 'cascade' }),
    reporterId: integer('reporter_id').references(() => users.id, { onDelete: 'set null' }),
    /** spam | offensive | harassment | private_info | other */
    reason: text('reason').notNull(),
    details: text('details'),
    /** open | resolved */
    status: text('status').notNull().default('open'),
    /** kept | removed, once resolved */
    action: text('action'),
    resolvedBy: integer('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at', { mode: 'string', withTimezone: true }),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_community_reports_org_status').on(table.organizationId, table.status, table.createdAt),
  ],
);
