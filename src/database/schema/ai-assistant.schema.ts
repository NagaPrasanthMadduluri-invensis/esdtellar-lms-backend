import { date, index, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { organizations } from './organizations.schema';
import { users } from './users.schema';

/**
 * The admin AI learning assistant (0126, v2 docs/ai-tutor/06). The service
 * reads and writes these with SQL in `ai-assistant.repository.ts`; the tables
 * are declared here so the schema stays the one map of the database.
 */
export const aiAssistantConversations = pgTable(
  'ai_assistant_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('ai_assistant_conversations_user').on(t.userId, t.updatedAt),
    index('ai_assistant_conversations_age').on(t.updatedAt),
  ],
);

export const aiAssistantMessages = pgTable(
  'ai_assistant_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id').notNull().references(() => aiAssistantConversations.id, { onDelete: 'cascade' }),
    organizationId: integer('organization_id').notNull(),
    userId: integer('user_id').notNull(),
    /** 'admin' | 'assistant' */
    role: text('role').notNull(),
    body: text('body').notNull(),
    blocks: jsonb('blocks').notNull().default([]),
    suggestions: jsonb('suggestions').notNull().default([]),
    followups: jsonb('followups').notNull().default([]),
    sources: jsonb('sources').notNull().default([]),
    notes: jsonb('notes').notNull().default([]),
    /** answer | refused_hr | unsupported | no_access */
    kind: text('kind'),
    promptVersion: text('prompt_version'),
    model: text('model'),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_assistant_messages_conversation').on(t.conversationId, t.createdAt)],
);

export const aiAssistantUsage = pgTable(
  'ai_assistant_usage',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    messages: integer('messages').notNull().default(0),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('ai_assistant_usage_user_day').on(t.userId, t.day)],
);
