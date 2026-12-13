import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { contentScope, type OrgScope } from '@/database/org-scope';

import type { ReadFacts } from './ingest/vision/vision.types';
import type { ChunkMeta } from './tutor-overview';

export interface OutlineLesson {
  id: number;
  title: string;
  module_id: number;
  module_title: string;
}

export interface ChunkHit {
  id: number;
  lesson_id: number | null;
  lesson_public_id: string | null;
  lesson_title: string | null;
  asset_ref: string;
  content_type: string;
  locator: Record<string, unknown>;
  heading: string | null;
  chunk_text: string;
  suspicious: boolean;
  score: number;
}

export interface TutorMessageRow {
  id: string;
  role: 'learner' | 'tutor';
  body: string;
  mode: string | null;
  grounded: boolean | null;
  citations: unknown[];
  followups: string[];
  lesson_id: number | null;
  created_at: string;
}

/**
 * Keyword query terms from a question: lower-case words of letters/digits,
 * de-duplicated, at most 24, joined with OR for `to_tsquery`. Only [a-z0-9]
 * survive, so nothing the learner types reaches tsquery syntax.
 */
export function tsQueryTerms(text: string): string {
  const words = (text.toLowerCase().normalize('NFKD').match(/[a-z0-9]{2,}/g) ?? []).slice(0, 60);
  return [...new Set(words)].slice(0, 24).join(' | ');
}

/**
 * The tutor's reads and writes. Chunk reads are CONTENT (`organization_id IN
 * (org, platform)` plus the course/lesson ids that `LearnerService.lessonAccess`
 * proved this learner may open). Conversations, messages and usage are
 * ACTIVITY (`orgScope` + the learner's own user id).
 */
@Injectable()
export class TutorRepository {
  private vectorColumn: Promise<boolean> | null = null;

  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /** Is the pgvector `embedding` column there (0125 adds it only where installed)? Checked once. */
  hasVectorColumn(): Promise<boolean> {
    this.vectorColumn ??= this.db
      .all<{ n: number | string }>(sql`
        SELECT COUNT(*) AS n FROM information_schema.columns
        WHERE table_name = 'ai_content_chunks' AND column_name = 'embedding'
      `)
      .then((rows) => Number(rows[0]?.n ?? 0) > 0)
      .catch(() => false);
    return this.vectorColumn;
  }

  async orgTutorEnabled(organizationId: number): Promise<boolean> {
    const rows = await this.db.all<{ v: number }>(sql`
      SELECT ai_tutor_enabled AS v FROM organizations WHERE id = ${organizationId}
    `);
    return Number(rows[0]?.v ?? 0) === 1;
  }

  /** The learner's and their manager's names, only to REDACT them from text. */
  async namesToRedact(scope: OrgScope, userId: number): Promise<string[]> {
    const rows = await this.db.all<{ first_name: string; last_name: string | null; m_first: string | null; m_last: string | null }>(sql`
      SELECT u.first_name, u.last_name, m.first_name AS m_first, m.last_name AS m_last
      FROM users u LEFT JOIN users m ON m.id = u.manager_id AND m.organization_id = u.organization_id
      WHERE u.id = ${userId} AND u.organization_id = ${scope.organizationId}
    `);
    const r = rows[0];
    return r ? [r.first_name, r.last_name, r.m_first, r.m_last].filter((x): x is string => !!x) : [];
  }

  /** What the index holds for a lesson (+ course-wide resources), for the status read. */
  /**
   * Admin preview: a lesson the admin's org can read (its own or platform
   * content) and every live lesson of its course, in any publish state.
   */
  async previewLesson(scope: OrgScope, lessonId: number): Promise<{
    id: number; title: string; course_id: number; course_name: string; lesson_ids: number[];
  } | null> {
    const rows = await this.db.all<{ id: number; title: string; course_id: number; course_name: string }>(sql`
      SELECT l.id, l.title, l.course_id, c.name AS course_name
      FROM lessons l JOIN courses c ON c.id = l.course_id
      WHERE l.id = ${lessonId} AND l.is_active = 1 AND ${contentScope('l', scope)}
    `);
    const lesson = rows[0];
    if (!lesson) return null;
    const ids = await this.db.all<{ id: number }>(sql`
      SELECT l.id FROM lessons l JOIN course_modules cm ON cm.id = l.module_id
      WHERE l.course_id = ${lesson.course_id} AND l.is_active = 1 AND cm.is_active = 1
    `);
    return { ...lesson, lesson_ids: ids.map((r) => Number(r.id)) };
  }

  async lessonIndexState(courseId: number, lessonId: number) {
    const rows = await this.db.all<{ status: string; status_reason: string | null; chunk_count: number; content_type: string; asset_ref: string; read_facts: ReadFacts | null }>(sql`
      SELECT status, status_reason, chunk_count, content_type, asset_ref, read_facts
      FROM ai_content_sources
      WHERE course_id = ${courseId} AND (lesson_id = ${lessonId} OR lesson_id IS NULL)
    `);
    return rows.map((r) => ({ ...r, chunk_count: Number(r.chunk_count) }));
  }

  private scopeFilter(scope: OrgScope, courseId: number, lessonIds: number[]) {
    const ids = lessonIds.length ? lessonIds : [-1];
    return sql`ch.course_id = ${courseId}
      AND (ch.lesson_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) OR ch.lesson_id IS NULL)
      AND ch.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
      AND (ch.lesson_id IS NULL OR l.content_type IS DISTINCT FROM 'quiz')`;
  }

  /** Keyword search (always available). Current lesson boosted ×1.5. */
  async keywordSearch(
    scope: OrgScope,
    courseId: number,
    lessonIds: number[],
    currentLessonId: number,
    question: string,
    limit: number,
  ): Promise<ChunkHit[]> {
    return this.searchTerms(scope, courseId, lessonIds, currentLessonId, tsQueryTerms(question), limit);
  }

  /**
   * Keyword search with ready-made `to_tsquery` terms. Callers build them with
   * `tsQueryTerms` / `widerQueryTerms`, which keep only [a-z0-9], `|` and `:*`.
   */
  async searchTerms(
    scope: OrgScope,
    courseId: number,
    lessonIds: number[],
    currentLessonId: number,
    terms: string,
    limit: number,
  ): Promise<ChunkHit[]> {
    if (!terms || !/^[a-z0-9:* |]+$/.test(terms)) return [];
    const rows = await this.db.all<ChunkHit>(sql`
      SELECT ch.id, ch.lesson_id, l.public_id AS lesson_public_id, l.title AS lesson_title,
             ch.asset_ref, ch.content_type, ch.locator, ch.heading, ch.chunk_text, ch.suspicious,
             ts_rank_cd(ch.tsv, q) * CASE WHEN ch.lesson_id = ${currentLessonId} THEN 1.5 ELSE 1 END AS score
      FROM ai_content_chunks ch
      LEFT JOIN lessons l ON l.id = ch.lesson_id
      CROSS JOIN to_tsquery('english', ${terms}) q
      WHERE ${this.scopeFilter(scope, courseId, lessonIds)} AND ch.tsv @@ q
      ORDER BY score DESC, ch.id
      LIMIT ${limit}
    `);
    return rows.map((r) => ({ ...r, id: Number(r.id), score: Number(r.score) }));
  }

  /** Semantic search (pgvector only). Score = cosine similarity, current lesson boosted. */
  async vectorSearch(
    scope: OrgScope,
    courseId: number,
    lessonIds: number[],
    currentLessonId: number,
    embedding: number[],
    limit: number,
  ): Promise<ChunkHit[]> {
    if (!(await this.hasVectorColumn())) return [];
    const literal = `[${embedding.map((x) => (Number.isFinite(x) ? x : 0)).join(',')}]`;
    const rows = await this.db.all<ChunkHit>(sql`
      SELECT ch.id, ch.lesson_id, l.public_id AS lesson_public_id, l.title AS lesson_title,
             ch.asset_ref, ch.content_type, ch.locator, ch.heading, ch.chunk_text, ch.suspicious,
             (1 - (ch.embedding <=> ${literal}::vector)) AS score
      FROM ai_content_chunks ch
      LEFT JOIN lessons l ON l.id = ch.lesson_id
      WHERE ${this.scopeFilter(scope, courseId, lessonIds)} AND ch.embedding IS NOT NULL
      ORDER BY ch.embedding <=> ${literal}::vector
      LIMIT ${limit}
    `);
    return rows.map((r) => ({ ...r, id: Number(r.id), score: Number(r.score) }));
  }

  /**
   * Up to two chunks at the learner's current place in this lesson (the video
   * time, the PDF page, the article section), so "what does this mean?" works.
   */
  async chunksAtPosition(
    scope: OrgScope,
    courseId: number,
    lessonId: number,
    position: TutorPosition,
  ): Promise<ChunkHit[]> {
    let where;
    let order = sql`ch.id`;
    if (position.seconds !== undefined) {
      where = sql`(ch.locator->>'start_seconds')::numeric <= ${position.seconds}
                  AND (ch.locator->>'end_seconds')::numeric >= ${position.seconds - 30}`;
    } else if (position.page !== undefined) {
      where = sql`(ch.locator->>'page_number')::int = ${position.page}`;
    } else if (position.sectionId) {
      where = sql`ch.locator->>'heading_anchor_id' = ${position.sectionId}`;
    } else if (position.scorm) {
      // The open SCO (when known); in it, the unit the bookmark names (its
      // tool id, or a clean slide number), else the SCO's first units.
      const { scoId, toolRef, unitIndex } = position.scorm;
      const sco = scoId ? sql`ch.locator->>'sco_id' = ${scoId}` : sql`TRUE`;
      const unit = [
        toolRef ? sql`ch.locator->>'tool_ref' = ${toolRef}` : null,
        unitIndex ? sql`ch.locator->>'unit_index' = ${String(unitIndex)}` : null,
      ].filter((x): x is NonNullable<typeof x> => !!x);
      if (!scoId && !unit.length) return [];
      const named = unit.length ? sql`(${sql.join(unit, sql` OR `)})` : sql`FALSE`;
      where = scoId ? sql`ch.content_type = 'scorm' AND ${sco}` : sql`ch.content_type = 'scorm' AND ${named}`;
      order = sql`CASE WHEN ${named} THEN 0 ELSE 1 END, (ch.locator->>'unit_index')::int NULLS LAST, ch.id`;
    } else {
      return [];
    }
    const rows = await this.db.all<ChunkHit>(sql`
      SELECT ch.id, ch.lesson_id, l.public_id AS lesson_public_id, l.title AS lesson_title,
             ch.asset_ref, ch.content_type, ch.locator, ch.heading, ch.chunk_text, ch.suspicious,
             0 AS score
      FROM ai_content_chunks ch
      LEFT JOIN lessons l ON l.id = ch.lesson_id
      WHERE ${this.scopeFilter(scope, courseId, [lessonId])} AND ch.lesson_id = ${lessonId} AND ${where}
      ORDER BY ${order}
      LIMIT 2
    `);
    return rows.map((r) => ({ ...r, id: Number(r.id), score: 0 }));
  }

  /**
   * Wider fallback: the current lesson's chunks nearest the learner's place
   * (closest video time or page), else the lesson's opening chunks.
   */
  async chunksNearPosition(
    scope: OrgScope,
    courseId: number,
    lessonId: number,
    position: TutorPosition,
    limit: number,
  ): Promise<ChunkHit[]> {
    let distance = sql`ch.source_id`; // no place: the lesson's opening chunks
    if (position.seconds !== undefined) {
      distance = sql`abs(coalesce((ch.locator->>'start_seconds')::numeric, 0) - ${position.seconds})`;
    } else if (position.page !== undefined) {
      distance = sql`abs(coalesce((ch.locator->>'page_number')::int, 1) - ${position.page})`;
    } else if (position.scorm?.unitIndex) {
      distance = sql`abs(coalesce((ch.locator->>'unit_index')::int, 1) - ${position.scorm.unitIndex})`;
    }
    const rows = await this.db.all<ChunkHit>(sql`
      SELECT ch.id, ch.lesson_id, l.public_id AS lesson_public_id, l.title AS lesson_title,
             ch.asset_ref, ch.content_type, ch.locator, ch.heading, ch.chunk_text, ch.suspicious,
             0 AS score
      FROM ai_content_chunks ch
      LEFT JOIN lessons l ON l.id = ch.lesson_id
      WHERE ${this.scopeFilter(scope, courseId, [lessonId])} AND ch.lesson_id = ${lessonId}
      ORDER BY ${distance}, ch.source_id, ch.id
      LIMIT ${limit}
    `);
    return rows.map((r) => ({ ...r, id: Number(r.id), score: 0 }));
  }

  /** Section titles of a lesson in document order (for suggested questions; titles only, never sent to a model). */
  async lessonSections(scope: OrgScope, courseId: number, lessonId: number, limit: number): Promise<string[]> {
    const rows = await this.db.all<{ title: string }>(sql`
      SELECT t.title FROM (
        SELECT coalesce(nullif(ch.heading, ''), ch.locator->>'section_title', ch.locator->>'unit_title') AS title,
               min(ch.source_id) AS s, min(ch.id) AS i
        FROM ai_content_chunks ch
        LEFT JOIN lessons l ON l.id = ch.lesson_id
        WHERE ${this.scopeFilter(scope, courseId, [lessonId])} AND ch.lesson_id = ${lessonId}
        GROUP BY 1
      ) t
      WHERE t.title IS NOT NULL AND length(t.title) BETWEEN 3 AND 60
      ORDER BY t.s, t.i
      LIMIT ${limit}
    `);
    return rows.map((r) => r.title);
  }

  /**
   * The course outline for broad questions: module and lesson titles in
   * course order, only for `lessonIds` (what the learner may open, or every
   * live lesson in the admin preview), live lessons in live modules, never a
   * graded test or quiz lesson. Titles only: the outline is never cited.
   */
  async courseOutline(scope: OrgScope, courseId: number, lessonIds: number[]): Promise<OutlineLesson[]> {
    if (!lessonIds.length) return [];
    const rows = await this.db.all<OutlineLesson>(sql`
      SELECT l.id, l.title, cm.id AS module_id, cm.title AS module_title
      FROM lessons l JOIN course_modules cm ON cm.id = l.module_id
      WHERE l.course_id = ${courseId} AND cm.course_id = ${courseId}
        AND l.id IN (${sql.join(lessonIds.map((id) => sql`${id}`), sql`, `)})
        AND l.is_active = 1 AND cm.is_active = 1 AND l.content_type IS DISTINCT FROM 'quiz'
        AND ${contentScope('l', scope)}
      ORDER BY cm.sort_order, cm.created_at, l.sort_order, l.created_at
    `);
    return rows.map((r) => ({ ...r, id: Number(r.id), module_id: Number(r.module_id) }));
  }

  /**
   * Where every chunk of these lessons sits, without its text, in document
   * order per lesson (source, then chunk). Broad questions sample from this,
   * then read only the chosen chunks' text.
   */
  async chunkIndex(scope: OrgScope, courseId: number, lessonIds: number[]): Promise<ChunkMeta[]> {
    if (!lessonIds.length) return [];
    const rows = await this.db.all<ChunkMeta>(sql`
      SELECT ch.id, ch.lesson_id, ch.source_id, ch.heading,
             coalesce(ch.locator->>'heading_anchor_id', ch.locator->>'section_title', ch.locator->>'unit_index') AS section,
             (length(ch.chunk_text) + 3) / 4 AS tokens
      FROM ai_content_chunks ch
      LEFT JOIN lessons l ON l.id = ch.lesson_id
      WHERE ${this.scopeFilter(scope, courseId, lessonIds)} AND ch.lesson_id IS NOT NULL
      ORDER BY ch.lesson_id, ch.source_id, ch.id
    `);
    return rows.map((r) => ({ ...r, id: Number(r.id), lesson_id: Number(r.lesson_id), source_id: Number(r.source_id), tokens: Number(r.tokens) }));
  }

  /** The chosen chunks' rows, re-checked against the same scope. Order is the caller's. */
  async chunksByIds(scope: OrgScope, courseId: number, lessonIds: number[], ids: number[]): Promise<ChunkHit[]> {
    if (!ids.length) return [];
    const rows = await this.db.all<ChunkHit>(sql`
      SELECT ch.id, ch.lesson_id, l.public_id AS lesson_public_id, l.title AS lesson_title,
             ch.asset_ref, ch.content_type, ch.locator, ch.heading, ch.chunk_text, ch.suspicious,
             0 AS score
      FROM ai_content_chunks ch
      LEFT JOIN lessons l ON l.id = ch.lesson_id
      WHERE ${this.scopeFilter(scope, courseId, lessonIds)}
        AND ch.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
    `);
    const byId = new Map(rows.map((r) => [Number(r.id), { ...r, id: Number(r.id), score: 0 }]));
    return ids.map((id) => byId.get(id)).filter((x): x is ChunkHit => !!x);
  }

  /**
   * Is the learner inside a graded assessment of this course they haven't
   * passed? Server-side half of the integrity lock (doc 04 §4).
   */
  async assessmentOpenAndUnpassed(scope: OrgScope, userId: number, courseId: number, assessmentId: number): Promise<boolean> {
    const rows = await this.db.all<{ n: number | string }>(sql`
      SELECT COUNT(*) AS n FROM assessments a
      WHERE a.id = ${assessmentId} AND a.course_id = ${courseId} AND a.is_active = 1
        AND a.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
        AND NOT EXISTS (
          SELECT 1 FROM user_assessment_attempts t
          WHERE t.assessment_id = a.id AND t.user_id = ${userId}
            AND t.organization_id = ${scope.organizationId} AND t.is_passed = 1
        )
    `);
    return Number(rows[0]?.n ?? 0) > 0;
  }

  /* ── conversations (ACTIVITY) ── */

  async findConversation(scope: OrgScope, userId: number, id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const rows = await this.db.all<{ id: string; course_id: number; lesson_id: number | null }>(sql`
      SELECT id, course_id, lesson_id FROM ai_tutor_conversations
      WHERE id = ${id} AND user_id = ${userId} AND organization_id = ${scope.organizationId}
    `);
    return rows[0] ? { ...rows[0], course_id: Number(rows[0].course_id) } : null;
  }

  async createConversation(scope: OrgScope, userId: number, courseId: number, lessonId: number): Promise<string> {
    const rows = await this.db.all<{ id: string }>(sql`
      INSERT INTO ai_tutor_conversations (organization_id, user_id, course_id, lesson_id)
      VALUES (${scope.organizationId}, ${userId}, ${courseId}, ${lessonId})
      RETURNING id
    `);
    return rows[0].id;
  }

  async recentTurns(conversationId: string, limit: number): Promise<Array<{ role: 'learner' | 'tutor'; body: string }>> {
    const rows = await this.db.all<{ role: 'learner' | 'tutor'; body: string }>(sql`
      SELECT role, body FROM ai_tutor_messages
      WHERE conversation_id = ${conversationId}
      ORDER BY created_at DESC, id DESC LIMIT ${limit}
    `);
    return rows.reverse();
  }

  async addMessage(
    scope: OrgScope,
    userId: number,
    conversationId: string,
    m: {
      role: 'learner' | 'tutor';
      body: string;
      lessonId: number;
      mode?: string;
      grounded?: boolean;
      citations?: unknown[];
      followups?: string[];
      promptVersion?: string;
      model?: string;
    },
  ): Promise<{ id: string; created_at: string }> {
    const rows = await this.db.all<{ id: string; created_at: string }>(sql`
      INSERT INTO ai_tutor_messages
        (conversation_id, organization_id, user_id, role, body, mode, grounded, citations, followups,
         lesson_id, prompt_version, model)
      VALUES (${conversationId}, ${scope.organizationId}, ${userId}, ${m.role}, ${m.body}, ${m.mode ?? null},
              ${m.grounded ?? null}, ${JSON.stringify(m.citations ?? [])}::jsonb,
              ${JSON.stringify(m.followups ?? [])}::jsonb, ${m.lessonId}, ${m.promptVersion ?? null}, ${m.model ?? null})
      RETURNING id, created_at
    `);
    await this.db.run(sql`
      UPDATE ai_tutor_conversations SET updated_at = now(), lesson_id = ${m.lessonId}
      WHERE id = ${conversationId}
    `);
    return rows[0];
  }

  async messages(conversationId: string): Promise<TutorMessageRow[]> {
    return this.db.all<TutorMessageRow>(sql`
      SELECT id, role, body, mode, grounded, citations, followups, lesson_id, created_at
      FROM ai_tutor_messages WHERE conversation_id = ${conversationId}
      ORDER BY created_at, id
    `);
  }

  async deleteConversation(scope: OrgScope, userId: number, id: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
    const rows = await this.db.all<{ id: string }>(sql`
      DELETE FROM ai_tutor_conversations
      WHERE id = ${id} AND user_id = ${userId} AND organization_id = ${scope.organizationId}
      RETURNING id
    `);
    return rows.length > 0;
  }

  // 30-day retention lives in the retention sweep (category ai_tutor_conversations).

  /* ── usage (ACTIVITY) ── */

  async messagesToday(userId: number, day: string): Promise<number> {
    const rows = await this.db.all<{ messages: number }>(sql`
      SELECT messages FROM ai_tutor_usage WHERE user_id = ${userId} AND day = ${day}
    `);
    return Number(rows[0]?.messages ?? 0);
  }

  /** Atomically take one message from today's allowance; false when the cap is reached. */
  async takeMessage(scope: OrgScope, userId: number, day: string, cap: number): Promise<boolean> {
    const rows = await this.db.all<{ messages: number }>(sql`
      INSERT INTO ai_tutor_usage (organization_id, user_id, day, messages)
      VALUES (${scope.organizationId}, ${userId}, ${day}, 1)
      ON CONFLICT (user_id, day) DO UPDATE
        SET messages = ai_tutor_usage.messages + 1, updated_at = now()
        WHERE ai_tutor_usage.messages < ${cap}
      RETURNING messages
    `);
    return rows.length > 0;
  }

  /** Give back a message taken for a call that never reached the model. */
  async refundMessage(userId: number, day: string): Promise<void> {
    await this.db.run(sql`
      UPDATE ai_tutor_usage SET messages = GREATEST(messages - 1, 0), updated_at = now()
      WHERE user_id = ${userId} AND day = ${day}
    `);
  }

}

/** The learner's place in the lesson, for `chunksAtPosition`. */
export interface TutorPosition {
  seconds?: number;
  page?: number;
  sectionId?: string;
  /** In a SCORM package: the open SCO and the unit its bookmark names, when it maps cleanly. */
  scorm?: { scoId?: string; toolRef?: string; unitIndex?: number };
}
