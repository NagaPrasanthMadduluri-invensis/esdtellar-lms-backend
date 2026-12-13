import {
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { courses, lessons } from './courses.schema';
import { organizations } from './organizations.schema';
import { users } from './users.schema';

/**
 * AI tutor content index and conversations (0125; v2 docs/ai-tutor/02, 04).
 *
 * CONTENT (`contentScope`): `ai_content_sources` / `ai_content_chunks` carry the
 * content OWNER's org (often the platform org), never the learner's. A learner
 * reaches chunks only through `LearnerService.lessonAccess` + course/lesson ids.
 *
 * The `tsv` (generated) and `embedding` (pgvector, added only where installed)
 * columns are not declared here: they are read and written with raw SQL.
 *
 * ACTIVITY (`orgScope`): conversations and messages belong to the learner's org.
 */
export const aiContentSources = pgTable(
  'ai_content_sources',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    courseId: integer('course_id').notNull().references(() => courses.id, { onDelete: 'cascade' }),
    lessonId: integer('lesson_id').references(() => lessons.id, { onDelete: 'cascade' }),
    /** 'lesson:12:body' | 'lesson:12:captions' | 'lesson:12:document' | 'resource:5' | 'course_resource:3' */
    assetRef: text('asset_ref').notNull(),
    contentType: text('content_type').notNull(),
    sourceVersion: text('source_version').notNull(),
    contentHash: text('content_hash'),
    /** queued | running | ready | partial | failed | skipped_too_large | unsupported | empty */
    status: text('status').notNull().default('queued'),
    /** Plain words shown to admins. */
    statusReason: text('status_reason'),
    chunkCount: integer('chunk_count').notNull().default(0),
    quarantinedBlocks: integer('quarantined_blocks').notNull().default(0),
    suspiciousBlocks: integer('suspicious_blocks').notNull().default(0),
    /** Pictures / narration read by vision or transcription and still unread (`ReadFacts`); NULL when none. */
    readFacts: jsonb('read_facts'),
    indexedAt: timestamp('indexed_at', { mode: 'string', withTimezone: true }),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('ai_content_sources_asset_ref').on(t.assetRef),
    index('ai_content_sources_course').on(t.courseId, t.lessonId),
  ],
);

export const aiContentChunks = pgTable(
  'ai_content_chunks',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    sourceId: integer('source_id').notNull().references(() => aiContentSources.id, { onDelete: 'cascade' }),
    organizationId: integer('organization_id').notNull(),
    courseId: integer('course_id').notNull(),
    moduleId: integer('module_id'),
    lessonId: integer('lesson_id'),
    assetRef: text('asset_ref').notNull(),
    contentType: text('content_type').notNull(),
    locator: jsonb('locator').$type<Record<string, unknown>>().notNull(),
    heading: text('heading'),
    chunkText: text('chunk_text').notNull(),
    tokenCount: integer('token_count').notNull().default(0),
    suspicious: boolean('suspicious').notNull().default(false),
    embeddingModel: text('embedding_model'),
  },
  (t) => [index('ai_content_chunks_scope').on(t.courseId, t.lessonId), index('ai_content_chunks_source').on(t.sourceId)],
);

export const aiAssetCache = pgTable(
  'ai_asset_cache',
  {
    contentHash: text('content_hash').notNull(),
    extractor: text('extractor').notNull(),
    model: text('model').notNull(),
    output: jsonb('output').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.contentHash, t.extractor, t.model] })],
);

export const aiTutorConversations = pgTable(
  'ai_tutor_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    courseId: integer('course_id').notNull().references(() => courses.id, { onDelete: 'cascade' }),
    lessonId: integer('lesson_id').references(() => lessons.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_tutor_conversations_user').on(t.userId, t.updatedAt)],
);

export const aiTutorMessages = pgTable(
  'ai_tutor_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id').notNull().references(() => aiTutorConversations.id, { onDelete: 'cascade' }),
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id').notNull(),
    /** learner | tutor */
    role: text('role').notNull(),
    /** Learner text AFTER redaction, or the tutor's answer. */
    body: text('body').notNull(),
    mode: text('mode'),
    grounded: boolean('grounded'),
    citations: jsonb('citations').$type<unknown[]>().notNull().default([]),
    followups: jsonb('followups').$type<string[]>().notNull().default([]),
    lessonId: integer('lesson_id'),
    promptVersion: text('prompt_version'),
    model: text('model'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_tutor_messages_conversation').on(t.conversationId, t.createdAt)],
);
