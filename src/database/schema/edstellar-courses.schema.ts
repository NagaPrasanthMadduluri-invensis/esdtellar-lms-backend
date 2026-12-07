import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Mirrors `edstellar_courses`, added by `0097_service_conversations.sql`.
 *
 * Edstellar's OWN course list, loaded by `scripts/import-edstellar-courses.mjs`.
 * PLATFORM-OWNED data: no `organization_id`, so neither `orgScope` nor
 * `contentScope` applies, the same standing as the `SERVICE_NAMES` catalogue.
 * The search column is a stored generated tsvector and is never written, so it
 * is not declared here (the table is only ever read through raw SQL for it).
 */
export const edstellarCourses = pgTable(
  'edstellar_courses',
  {
    id: serial('id').primaryKey(),
    publicId: uuid('public_id').notNull().defaultRandom(),
    name: text('name').notNull(),
    category: text('category').notNull(),
    description: text('description').notNull().default(''),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('edstellar_courses_public_id_key').on(table.publicId),
    uniqueIndex('idx_edstellar_courses_name_category').on(
      sql`lower(${table.name})`,
      sql`lower(${table.category})`,
    ),
    index('idx_edstellar_courses_category_name')
      .on(table.category, table.name)
      .where(sql`${table.isActive}`),
  ],
);

export type EdstellarCourseRow = typeof edstellarCourses.$inferSelect;
