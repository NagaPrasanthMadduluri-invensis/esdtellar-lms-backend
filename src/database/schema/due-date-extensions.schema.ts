import {
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { courses } from './courses.schema';
import { userCourseAssignments } from './enrollments.schema';
import { organizations } from './organizations.schema';
import { users } from './users.schema';

/**
 * A learner asking for more time on an overdue course (0098), and the
 * Admin's answer.
 *
 * The row is the request and its decision. What an approval does to the
 * course — a new `user_course_assignments.due_date` — is written in the same
 * transaction, so the lock lifts exactly when the request says approved.
 *
 * Two limits are enforced by the database rather than by the service alone:
 * one PENDING request per assignment is a partial unique index (declared in
 * migration 0098 only, like `idx_notifications_unread`), and the cap of two
 * requests per assignment is a single conditional INSERT in the repository.
 * Dates are `text` (`YYYY-MM-DD`), matching `user_course_assignments.due_date`.
 */
export const dueDateExtensionRequests = pgTable(
  'due_date_extension_requests',
  {
    id: serial('id').primaryKey(),
    /** Activity: always the learner's own org. */
    organizationId: integer('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    assignmentId: integer('assignment_id')
      .notNull()
      .references(() => userCourseAssignments.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    courseId: integer('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),

    /** Plain text, 10 to 500 characters. */
    reason: text('reason').notNull(),
    /** One of `EXTENSION_STATUSES`. */
    status: text('status').notNull().default('pending'),
    /** The stored due date when the learner asked. */
    dueDateAtRequest: text('due_date_at_request'),
    /** The date an approval set. */
    newDueDate: text('new_due_date'),
    decidedBy: integer('decided_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    decidedAt: timestamp('decided_at', { mode: 'string', withTimezone: true }),
    decisionNote: text('decision_note'),

    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_due_ext_assignment').on(table.assignmentId, table.createdAt),
    index('idx_due_ext_org_status').on(
      table.organizationId,
      table.status,
      table.createdAt,
    ),
    index('idx_due_ext_user').on(table.userId),
    index('idx_due_ext_course').on(table.courseId),
  ],
);
