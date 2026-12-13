import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { indiaDaySql, indiaHourSql, indiaTodaySql } from '@/database/india-time';
import { idList } from '@/database/id-list';
import { isMandatory } from '@/common/course-taxonomy';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';
import { courseCompleteSql } from '@/modules/journeys/course-complete.sql';

import { MIN_RESPONSES } from './assistant-guards';

export interface AssistantMessageRow {
  id: string;
  role: 'admin' | 'assistant';
  body: string;
  blocks: unknown[];
  suggestions: unknown[];
  followups: string[];
  sources: unknown[];
  notes: string[];
  kind: string | null;
  created_at: string;
}

export interface CatalogueCourse {
  id: number;
  public_id: string;
  name: string;
  enrolled: number;
}

export interface CourseLesson {
  id: number;
  public_id: string;
  title: string;
  content_type: string;
  duration_minutes: number | null;
  is_active: number;
  module_active: number | null;
}

/**
 * The assistant's own reads and writes.
 *
 * Conversations, messages and usage are ACTIVITY (`orgScope` + the admin's own
 * user id). The course reads are CONTENT (`contentScope`).
 *
 * The aggregates further down exist because no service answers them
 * (v2 docs/ai-tutor/06 §4 rubric: first-attempt pass rate, per-question
 * difficulty, lesson drop-off, overdue share, ratings per course, and when
 * people learn). Every one returns COUNTS per course, lesson, question or
 * time bucket, never a person, and every one is `orgScope`d on the activity
 * table it reads. Everything a service already answers (reports, dashboard,
 * hours, engagement, readiness, questions) is called through that service.
 */
export interface AssignmentStatus {
  user_id: number;
  course_id: number;
  department: string | null;
  location: string | null;
  job_level: string | null;
  job_role: string | null;
  is_complete: boolean;
  is_overdue: boolean;
}

@Injectable()
export class AssistantRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  async orgAssistantEnabled(organizationId: number): Promise<boolean> {
    const rows = await this.db.all<{ v: number }>(sql`
      SELECT ai_assistant_enabled AS v FROM organizations WHERE id = ${organizationId}
    `);
    return Number(rows[0]?.v ?? 0) === 1;
  }

  /** The org's community and leaderboard switches (playbook practices that need them). */
  async features(organizationId: number): Promise<{ community: boolean; leaderboard: boolean }> {
    const rows = await this.db.all<{ community: number; leaderboard: number }>(sql`
      SELECT community_enabled AS community, leaderboard_enabled AS leaderboard FROM organizations WHERE id = ${organizationId}
    `);
    return { community: Number(rows[0]?.community ?? 0) === 1, leaderboard: Number(rows[0]?.leaderboard ?? 0) === 1 };
  }

  /* ── conversations (ACTIVITY, own only) ── */

  async findConversation(scope: OrgScope, userId: number, id: string): Promise<{ id: string } | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const rows = await this.db.all<{ id: string }>(sql`
      SELECT id FROM ai_assistant_conversations
      WHERE id = ${id} AND user_id = ${userId} AND organization_id = ${scope.organizationId}
    `);
    return rows[0] ?? null;
  }

  async createConversation(scope: OrgScope, userId: number): Promise<string> {
    const rows = await this.db.all<{ id: string }>(sql`
      INSERT INTO ai_assistant_conversations (organization_id, user_id)
      VALUES (${scope.organizationId}, ${userId}) RETURNING id
    `);
    return rows[0].id;
  }

  async recentTurns(conversationId: string, limit: number): Promise<Array<{ role: 'admin' | 'assistant'; body: string; sources: unknown }>> {
    const rows = await this.db.all<{ role: 'admin' | 'assistant'; body: string; sources: unknown }>(sql`
      SELECT role, body, sources FROM ai_assistant_messages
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
      role: 'admin' | 'assistant';
      body: string;
      blocks?: unknown[];
      suggestions?: unknown[];
      followups?: string[];
      sources?: unknown[];
      notes?: string[];
      kind?: string;
      promptVersion?: string;
      model?: string | null;
    },
  ): Promise<{ id: string; created_at: string }> {
    const rows = await this.db.all<{ id: string; created_at: string }>(sql`
      INSERT INTO ai_assistant_messages
        (conversation_id, organization_id, user_id, role, body, blocks, suggestions, followups, sources, notes,
         kind, prompt_version, model)
      VALUES (${conversationId}, ${scope.organizationId}, ${userId}, ${m.role}, ${m.body},
              ${JSON.stringify(m.blocks ?? [])}::jsonb, ${JSON.stringify(m.suggestions ?? [])}::jsonb,
              ${JSON.stringify(m.followups ?? [])}::jsonb, ${JSON.stringify(m.sources ?? [])}::jsonb,
              ${JSON.stringify(m.notes ?? [])}::jsonb, ${m.kind ?? null}, ${m.promptVersion ?? null}, ${m.model ?? null})
      RETURNING id, created_at
    `);
    await this.db.run(sql`UPDATE ai_assistant_conversations SET updated_at = now() WHERE id = ${conversationId}`);
    return rows[0];
  }

  /** The admin's own chats, newest first, titled by their first question (not by a "hi" before it). */
  async conversations(scope: OrgScope, userId: number): Promise<Array<{ id: string; title: string; questions: number; updated_at: string }>> {
    const rows = await this.db.all<{ id: string; title: string | null; questions: number; updated_at: string }>(sql`
      SELECT c.id, c.updated_at,
             (SELECT LEFT(m.body, 160) FROM ai_assistant_messages m
               WHERE m.conversation_id = c.id AND m.role = 'admin'
               ORDER BY ((SELECT r.kind FROM ai_assistant_messages r
                           WHERE r.conversation_id = c.id AND r.role = 'assistant' AND r.created_at >= m.created_at
                           ORDER BY r.created_at, r.id LIMIT 1) IS NOT DISTINCT FROM 'small_talk'), m.created_at, m.id LIMIT 1) AS title,
             (SELECT COUNT(*)::int FROM ai_assistant_messages m WHERE m.conversation_id = c.id AND m.role = 'admin') AS questions
      FROM ai_assistant_conversations c
      WHERE c.user_id = ${userId} AND c.organization_id = ${scope.organizationId}
      ORDER BY c.updated_at DESC LIMIT 50
    `);
    return rows.filter((r) => r.title).map((r) => ({ id: r.id, title: r.title!, questions: Number(r.questions), updated_at: r.updated_at }));
  }

  async messages(conversationId: string): Promise<AssistantMessageRow[]> {
    return this.db.all<AssistantMessageRow>(sql`
      SELECT id, role, body, blocks, suggestions, followups, sources, notes, kind, created_at
      FROM ai_assistant_messages WHERE conversation_id = ${conversationId}
      ORDER BY created_at, id
    `);
  }

  async deleteConversation(scope: OrgScope, userId: number, id: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
    const rows = await this.db.all<{ id: string }>(sql`
      DELETE FROM ai_assistant_conversations
      WHERE id = ${id} AND user_id = ${userId} AND organization_id = ${scope.organizationId}
      RETURNING id
    `);
    return rows.length > 0;
  }

  // 30-day retention lives in the retention sweep (category ai_assistant_conversations).

  /* ── usage (ACTIVITY) ── */

  async messagesToday(userId: number, day: string): Promise<number> {
    const rows = await this.db.all<{ messages: number }>(sql`
      SELECT messages FROM ai_assistant_usage WHERE user_id = ${userId} AND day = ${day}
    `);
    return Number(rows[0]?.messages ?? 0);
  }

  /** Atomically take one question from today's allowance; false when the cap is reached. */
  async takeMessage(scope: OrgScope, userId: number, day: string, cap: number): Promise<boolean> {
    const rows = await this.db.all<{ messages: number }>(sql`
      INSERT INTO ai_assistant_usage (organization_id, user_id, day, messages)
      VALUES (${scope.organizationId}, ${userId}, ${day}, 1)
      ON CONFLICT (user_id, day) DO UPDATE
        SET messages = ai_assistant_usage.messages + 1, updated_at = now()
        WHERE ai_assistant_usage.messages < ${cap}
      RETURNING messages
    `);
    return rows.length > 0;
  }

  async refundMessage(userId: number, day: string): Promise<void> {
    await this.db.run(sql`
      UPDATE ai_assistant_usage SET messages = GREATEST(messages - 1, 0), updated_at = now()
      WHERE user_id = ${userId} AND day = ${day}
    `);
  }

  /* ── courses (CONTENT) ── */

  /** The courses the admin's org can read, most enrolled first: the planner's course list. */
  async courseCatalogue(scope: OrgScope): Promise<CatalogueCourse[]> {
    const rows = await this.db.all<CatalogueCourse>(sql`
      SELECT c.id, c.public_id, c.name,
             (SELECT COUNT(*)::int FROM user_course_assignments uca
               WHERE uca.course_id = c.id AND ${orgScope('uca', scope)}) AS enrolled
      FROM courses c
      WHERE ${contentScope('c', scope)}
        AND c.is_active = 1 AND c.archived_at IS NULL
        AND c.session_id IS NULL AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL
      ORDER BY enrolled DESC, c.name
      LIMIT 400
    `);
    return rows.map((r) => ({ ...r, id: Number(r.id), enrolled: Number(r.enrolled), public_id: String(r.public_id) }));
  }

  /** One course the org can read, for `context.course_id` (also drafts and archived: the admin may be on its page). */
  async courseById(scope: OrgScope, courseId: number): Promise<CatalogueCourse | null> {
    const rows = await this.db.all<CatalogueCourse>(sql`
      SELECT c.id, c.public_id, c.name,
             (SELECT COUNT(*)::int FROM user_course_assignments uca
               WHERE uca.course_id = c.id AND ${orgScope('uca', scope)}) AS enrolled
      FROM courses c WHERE c.id = ${courseId} AND ${contentScope('c', scope)}
    `);
    const r = rows[0];
    return r ? { ...r, id: Number(r.id), enrolled: Number(r.enrolled), public_id: String(r.public_id) } : null;
  }

  /** Active lesson counts and the mandatory rule's inputs per course, for the course list. */
  async courseSummaries(scope: OrgScope, courseIds: number[]): Promise<Map<number, { lessons: number; mandatory: boolean }>> {
    if (!courseIds.length) return new Map();
    const rows = await this.db.all<{ id: number; lessons: number; is_mandatory: number; category: string | null }>(sql`
      SELECT c.id, c.is_mandatory, c.category,
             (SELECT COUNT(*)::int FROM lessons l JOIN course_modules cm ON cm.id = l.module_id
               WHERE l.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1 AND ${contentScope('l', scope)}) AS lessons
      FROM courses c WHERE c.id IN ${idList(courseIds)} AND ${contentScope('c', scope)}
    `);
    return new Map(rows.map((r) => [Number(r.id), {
      lessons: Number(r.lessons), mandatory: isMandatory({ isMandatory: Number(r.is_mandatory ?? 0), category: r.category }),
    }]));
  }

  /** Every active learner's assignment of these courses, with where it stands today (grouped and k-anonymised by the caller). */
  async assignmentStatus(scope: OrgScope, courseIds: number[]): Promise<AssignmentStatus[]> {
    if (!courseIds.length) return [];
    const rows = await this.db.all<AssignmentStatus>(sql`
      SELECT s.*, (s.due_date IS NOT NULL AND s.due_date::date < ${indiaTodaySql()} AND NOT s.is_complete) AS is_overdue
      FROM (
        SELECT uca.user_id, uca.course_id, uca.due_date, u.department, u.location, u.job_level, u.job_role,
               ${courseCompleteSql(sql`uca.course_id`, sql`uca.user_id`)} AS is_complete
        FROM user_course_assignments uca JOIN users u ON u.id = uca.user_id
        WHERE ${orgScope('uca', scope)} AND uca.course_id IN ${idList(courseIds)} AND u.role = 'learner' AND u.is_active = 1
      ) s
    `);
    return rows.map((r) => ({ ...r, user_id: Number(r.user_id), course_id: Number(r.course_id), is_complete: r.is_complete === true, is_overdue: r.is_overdue === true }));
  }

  /** How many different learners stand behind `learningTimes` (A4). */
  async learningTimesPeople(scope: OrgScope, from: string, to: string, departments: string[]): Promise<number> {
    const dept = departments.length
      ? sql`AND u.department IN (${sql.join(departments.map((d) => sql`${d}`), sql`, `)})`
      : sql``;
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(DISTINCT ulc.user_id)::int AS n
      FROM user_lesson_completions ulc JOIN users u ON u.id = ulc.user_id
      WHERE ${orgScope('ulc', scope)} AND u.role = 'learner'
        AND ${indiaDaySql(sql`ulc.completed_at`)} BETWEEN ${from}::date AND ${to}::date ${dept}
    `);
    return Number(rows[0]?.n ?? 0);
  }

  /** A course's lessons in learner order, with their stated minutes. */
  async courseLessons(scope: OrgScope, courseId: number): Promise<CourseLesson[]> {
    const rows = await this.db.all<CourseLesson>(sql`
      SELECT l.id, l.public_id, l.title, l.content_type, l.duration_minutes, l.is_active, cm.is_active AS module_active
      FROM lessons l LEFT JOIN course_modules cm ON cm.id = l.module_id
      WHERE l.course_id = ${courseId} AND ${contentScope('l', scope)}
      ORDER BY cm.sort_order NULLS LAST, cm.id, l.sort_order, l.id
    `);
    return rows.map((r) => ({ ...r, id: Number(r.id), public_id: String(r.public_id) }));
  }

  /* ── course aggregates (ACTIVITY counts; no service answers these) ── */

  /** Overall rating per course (each answer's first rating question, 1-5), only with ≥ MIN_RESPONSES answers. */
  async courseRatings(scope: OrgScope, courseIds: number[]): Promise<Map<number, { avg: number; responses: number }>> {
    if (!courseIds.length) return new Map();
    const rows = await this.db.all<{ course_id: number; avg: number; responses: number }>(sql`
      SELECT a.course_id, ROUND(AVG(a.n)::numeric, 1) AS avg, COUNT(*)::int AS responses
      FROM (
        SELECT cf.course_id,
               CASE WHEN (cf.answers ->> (
                 SELECT q.id::text FROM feedback_template_questions q
                  WHERE q.template_id = cf.template_id AND q.question_type = 'rating'
                  ORDER BY q.sort_order, q.id LIMIT 1)) ~ '^[1-5]$'
               THEN (cf.answers ->> (
                 SELECT q.id::text FROM feedback_template_questions q
                  WHERE q.template_id = cf.template_id AND q.question_type = 'rating'
                  ORDER BY q.sort_order, q.id LIMIT 1))::int END AS n
        FROM course_feedback cf
        WHERE ${orgScope('cf', scope)} AND cf.course_id IN ${idList(courseIds)}
      ) a
      WHERE a.n IS NOT NULL
      GROUP BY a.course_id
      HAVING COUNT(*) >= ${MIN_RESPONSES}
    `);
    return new Map(rows.map((r) => [Number(r.course_id), { avg: Number(r.avg), responses: Number(r.responses) }]));
  }

  /** Per course: learners who attempted an assessment, and how many passed on their first attempt. */
  async firstAttemptPass(scope: OrgScope, courseIds: number[]): Promise<Map<number, { learners: number; firstPass: number }>> {
    if (!courseIds.length) return new Map();
    const rows = await this.db.all<{ course_id: number; learners: number; first_pass: number }>(sql`
      SELECT f.course_id, COUNT(*)::int AS learners, COUNT(*) FILTER (WHERE f.is_passed = 1)::int AS first_pass
      FROM (
        SELECT DISTINCT ON (a.course_id, t.user_id) a.course_id, t.user_id, t.is_passed
        FROM user_assessment_attempts t JOIN assessments a ON a.id = t.assessment_id
        WHERE ${orgScope('t', scope)} AND a.course_id IN ${idList(courseIds)} AND t.status = 'graded'
        ORDER BY a.course_id, t.user_id, t.submitted_at, t.id
      ) f
      GROUP BY f.course_id
    `);
    return new Map(rows.map((r) => [Number(r.course_id), { learners: Number(r.learners), firstPass: Number(r.first_pass) }]));
  }

  /** Per course: assignments past their due date and not completed, out of assignments with a due date. */
  async overdue(scope: OrgScope, courseIds: number[]): Promise<Map<number, { withDue: number; overdue: number }>> {
    if (!courseIds.length) return new Map();
    const rows = await this.db.all<{ course_id: number; with_due: number; overdue: number }>(sql`
      SELECT uca.course_id, COUNT(*)::int AS with_due,
             COUNT(*) FILTER (WHERE uca.due_date::date < ${indiaTodaySql()}
                              AND NOT ${courseCompleteSql(sql`uca.course_id`, sql`uca.user_id`)})::int AS overdue
      FROM user_course_assignments uca JOIN users u ON u.id = uca.user_id
      WHERE ${orgScope('uca', scope)} AND uca.course_id IN ${idList(courseIds)}
        AND uca.due_date IS NOT NULL AND u.is_active = 1
      GROUP BY uca.course_id
    `);
    return new Map(rows.map((r) => [Number(r.course_id), { withDue: Number(r.with_due), overdue: Number(r.overdue) }]));
  }

  /** Per lesson of one course: how many enrolled learners have completed it (for the drop-off lesson). */
  async lessonFunnel(scope: OrgScope, courseId: number): Promise<Map<number, number>> {
    const rows = await this.db.all<{ lesson_id: number; learners: number }>(sql`
      SELECT ulc.lesson_id, COUNT(DISTINCT ulc.user_id)::int AS learners
      FROM user_lesson_completions ulc
      JOIN lessons l ON l.id = ulc.lesson_id AND l.course_id = ${courseId}
      JOIN user_course_assignments uca ON uca.user_id = ulc.user_id AND uca.course_id = ${courseId}
      WHERE ${orgScope('ulc', scope)} AND ${orgScope('uca', scope)}
      GROUP BY ulc.lesson_id
    `);
    return new Map(rows.map((r) => [Number(r.lesson_id), Number(r.learners)]));
  }

  /**
   * Per question of one course's active assessments: answers given in this
   * org, the share correct, and options nobody picked (choice questions).
   */
  async questionStats(scope: OrgScope, courseId: number): Promise<Array<{
    question_id: number; assessment_id: number; answers: number; correct: number; options: number; unpicked: number;
  }>> {
    const rows = await this.db.all<{
      question_id: number; assessment_id: number; answers: number; correct: number; options: number; unpicked: number;
    }>(sql`
      SELECT q.id AS question_id, q.assessment_id,
             (SELECT COUNT(*)::int FROM user_assessment_answers ans
               WHERE ans.question_id = q.id AND ${orgScope('ans', scope)}) AS answers,
             (SELECT COUNT(*)::int FROM user_assessment_answers ans
               WHERE ans.question_id = q.id AND ${orgScope('ans', scope)} AND ans.is_correct = 1) AS correct,
             (SELECT COUNT(*)::int FROM assessment_options o WHERE o.question_id = q.id) AS options,
             (SELECT COUNT(*)::int FROM assessment_options o
               WHERE o.question_id = q.id
                 AND NOT EXISTS (SELECT 1 FROM user_assessment_answers ans
                                  WHERE ans.selected_option_id = o.id AND ${orgScope('ans', scope)})) AS unpicked
      FROM assessment_questions q JOIN assessments a ON a.id = q.assessment_id
      WHERE a.course_id = ${courseId} AND a.is_active = 1 AND ${contentScope('a', scope)}
      ORDER BY a.id, q.sort_order, q.id
    `);
    return rows.map((r) => ({
      question_id: Number(r.question_id), assessment_id: Number(r.assessment_id), answers: Number(r.answers),
      correct: Number(r.correct), options: Number(r.options), unpicked: Number(r.unpicked),
    }));
  }

  /**
   * How well the tutor index covers one assessment question: the most of its
   * key terms any one chunk of the course contains. Terms are built by the
   * caller from [a-z0-9] only (see `keyTerms`), so nothing typed reaches
   * tsquery syntax. Content read: chunks of the org's own or platform courses.
   */
  async bestTermMatch(scope: OrgScope, courseId: number, terms: string[]): Promise<number> {
    const safe = terms.filter((t) => /^[a-z0-9]{3,}$/.test(t)).slice(0, 6);
    if (!safe.length) return 0;
    const parts = safe.map((t) => sql`(ch.tsv @@ to_tsquery('english', ${`${t}:*`}))::int`);
    const rows = await this.db.all<{ best: number | null }>(sql`
      SELECT MAX(${sql.join(parts, sql` + `)}) AS best
      FROM ai_content_chunks ch
      LEFT JOIN lessons l ON l.id = ch.lesson_id
      WHERE ch.course_id = ${courseId}
        AND ch.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
        AND (ch.lesson_id IS NULL OR l.content_type IS DISTINCT FROM 'quiz')
    `);
    return Number(rows[0]?.best ?? 0);
  }

  /** Indexed tokens per lesson of one course (the tutor index; content), for "longer than stated". */
  async lessonTokens(scope: OrgScope, courseId: number): Promise<Map<number, number>> {
    const rows = await this.db.all<{ lesson_id: number; tokens: number }>(sql`
      SELECT ch.lesson_id, COALESCE(SUM(ch.token_count), 0)::int AS tokens
      FROM ai_content_chunks ch
      WHERE ch.course_id = ${courseId} AND ch.lesson_id IS NOT NULL
        AND ch.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
        AND ch.content_type NOT IN ('video', 'audio')
      GROUP BY ch.lesson_id
    `);
    return new Map(rows.map((r) => [Number(r.lesson_id), Number(r.tokens)]));
  }

  /** Whether the tutor index holds anything for the course. */
  async indexedChunks(scope: OrgScope, courseId: number): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM ai_content_chunks ch
      WHERE ch.course_id = ${courseId}
        AND ch.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
    `);
    return Number(rows[0]?.n ?? 0);
  }

  /* ── engagement patterns (ACTIVITY counts) ── */

  /**
   * Lesson completions in a window by India weekday (1 = Monday … 7 = Sunday)
   * and by part of day, optionally for some departments. Counts only.
   */
  async learningTimes(scope: OrgScope, from: string, to: string, departments: string[]): Promise<{
    weekdays: Array<{ dow: number; n: number }>; dayparts: Array<{ part: string; n: number }>;
  }> {
    const dept = departments.length
      ? sql`AND u.department IN (${sql.join(departments.map((d) => sql`${d}`), sql`, `)})`
      : sql``;
    const day = indiaDaySql(sql`ulc.completed_at`);
    const base = sql`
      FROM user_lesson_completions ulc JOIN users u ON u.id = ulc.user_id
      WHERE ${orgScope('ulc', scope)} AND u.role = 'learner'
        AND ${day} BETWEEN ${from}::date AND ${to}::date ${dept}`;
    const [weekdays, dayparts] = await Promise.all([
      this.db.all<{ dow: number; n: number }>(sql`
        -- 1 Jan 2001 was a Monday: 1 = Monday ... 7 = Sunday.
        SELECT ((((${day}) - DATE '2001-01-01') % 7 + 7) % 7 + 1)::int AS dow, COUNT(*)::int AS n ${base} GROUP BY 1 ORDER BY 1`),
      this.db.all<{ part: string; n: number }>(sql`
        SELECT CASE WHEN ${indiaHourSql(sql`ulc.completed_at`)} < 12 THEN 'morning'
                    WHEN ${indiaHourSql(sql`ulc.completed_at`)} < 17 THEN 'afternoon'
                    ELSE 'evening' END AS part,
               COUNT(*)::int AS n ${base} GROUP BY 1`),
    ]);
    return {
      weekdays: weekdays.map((r) => ({ dow: Number(r.dow), n: Number(r.n) })),
      dayparts: dayparts.map((r) => ({ part: r.part, n: Number(r.n) })),
    };
  }

  /**
   * The learning-habit signal: active learners by how many of the last four
   * India weeks they completed a lesson in (0-4). Counts of people only.
   */
  async activeWeeks(scope: OrgScope, departments: string[]): Promise<Array<{ weeks: number; learners: number }>> {
    const dept = departments.length
      ? sql`AND u.department IN (${sql.join(departments.map((d) => sql`${d}`), sql`, `)})`
      : sql``;
    const rows = await this.db.all<{ weeks: number; learners: number }>(sql`
      SELECT w.weeks, COUNT(*)::int AS learners FROM (
        SELECT u.id,
               (SELECT COUNT(DISTINCT FLOOR((${indiaTodaySql()} - ${indiaDaySql(sql`ulc.completed_at`)}) / 7))::int
                  FROM user_lesson_completions ulc
                 WHERE ulc.user_id = u.id AND ${orgScope('ulc', scope)}
                   AND ${indiaDaySql(sql`ulc.completed_at`)} > ${indiaTodaySql()} - 28) AS weeks
        FROM users u
        WHERE ${orgScope('u', scope)} AND u.role = 'learner' AND u.is_active = 1 ${dept}
      ) w GROUP BY w.weeks ORDER BY w.weeks
    `);
    return rows.map((r) => ({ weeks: Number(r.weeks), learners: Number(r.learners) }));
  }
}
