import { Injectable } from '@nestjs/common';
import { courseCompleteSql, courseCompletedAtSql } from '@/modules/journeys/course-complete.sql';
import { sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { orgScope, type OrgScope } from '@/database/org-scope';
import { feedbackTemplateQuestions } from '@/database/schema';
import { pointEventsSql } from '@/modules/leaderboard/point-events.sql';

/**
 * Every query over the course-feedback tables.
 *
 * RAW SQL THROUGHOUT for the reads, and every row shape below is snake_case.
 * §10.10 records this defect seven times: a repository that mixes Drizzle
 * `.select()` (camelCase) with raw SQL (snake_case) hands two different key
 * sets for the same row depending on which method produced it. The two writes
 * that use the query builder (`replaceQuestions`, in a transaction) return
 * nothing, so there is no shape to disagree about.
 *
 * TWO SCOPES, AND THE DIFFERENCE MATTERS HERE MORE THAN USUAL:
 *
 *   - a TEMPLATE is per-tenant data, always `orgScope`. There is deliberately
 *     no platform-owned template: the whole point is that an admin may edit
 *     the wording, and a shared row would mean one org rewriting everybody's
 *     form.
 *   - a RESPONSE is ACTIVITY, so `orgScope` too — even though the COURSE it
 *     is about may be platform-owned and shared. That is exactly the class of
 *     bug §10.12 records: the content predicate says whether this admin may
 *     see the course, and nothing at all about whose opinion is being counted
 *     against it.
 */

/** A template row as the admin list returns it. */
export interface TemplateRow {
  id: number;
  organization_id: number;
  key: string;
  name: string;
  description: string | null;
  is_system: number;
  is_active: number;
  question_count: number;
  course_count: number;
  response_count: number;
  created_at: string;
  updated_at: string;
}

export interface QuestionRow {
  id: number;
  template_id: number;
  sort_order: number;
  question_type: string;
  prompt: string;
  options: string[] | null;
  is_required: number;
}

export interface ResponseRow {
  id: number;
  course_id: number;
  course_name: string;
  template_id: number | null;
  template_name: string | null;
  user_id: number;
  learner_name: string;
  learner_email: string;
  department: string | null;
  answers: Record<string, unknown>;
  created_at: string;
}

/**
 * A course-feedback row as the LEARNER-FACING reviews panel reads it.
 *
 * It carries a FIRST NAME and a LAST INITIAL and nothing else that identifies
 * the author — no `user_id`, no email, no surname. §10.24's rule is "anonymous
 * to everyone except the admin"; the owner relaxed it (2026-10-13) to show a
 * first name and a last initial on the course page as social proof, and this
 * row shape is the whole of that relaxation. The initial is taken in SQL so the
 * full surname never leaves the database.
 */
export interface ReviewRow {
  id: number;
  template_id: number | null;
  answers: Record<string, unknown>;
  created_at: string;
  first_name: string | null;
  last_initial: string | null;
}

/** What the resolver needs to decide which form a course shows. */
export interface CourseFeedbackConfigRow {
  id: number;
  name: string;
  category: string | null;
  session_id: number | null;
  feedback_enabled: number;
  feedback_template_id: number | null;
}

@Injectable()
export class SurveysRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /* ───────────────────────────── Templates ───────────────────────────── */

  /**
   * Every template in the org, with three correlated counts.
   *
   * Counts in SQL, not a follow-up query per template (§7.1/§7.2) — the page
   * shows all three on every card and a list of six templates must still cost
   * one round trip.
   */
  async listTemplates(scope: OrgScope): Promise<TemplateRow[]> {
    return this.db.all<TemplateRow>(sql`
      SELECT ft.id,
             ft.organization_id,
             ft.key,
             ft.name,
             ft.description,
             ft.is_system,
             ft.is_active,
             (SELECT COUNT(*)::int FROM feedback_template_questions q
               WHERE q.template_id = ft.id)              AS question_count,
             (SELECT COUNT(*)::int FROM courses c
               WHERE c.feedback_template_id = ft.id)     AS course_count,
             (SELECT COUNT(*)::int FROM course_feedback cf
               WHERE cf.template_id = ft.id
                 AND ${orgScope('cf', scope)})           AS response_count,
             ft.created_at,
             ft.updated_at
        FROM feedback_templates ft
       WHERE ${orgScope('ft', scope)}
       ORDER BY ft.is_system DESC, ft.id
    `);
  }

  async findTemplate(
    scope: OrgScope,
    templateId: number,
  ): Promise<TemplateRow | null> {
    const rows = await this.db.all<TemplateRow>(sql`
      SELECT ft.id, ft.organization_id, ft.key, ft.name, ft.description,
             ft.is_system, ft.is_active,
             (SELECT COUNT(*)::int FROM feedback_template_questions q
               WHERE q.template_id = ft.id)          AS question_count,
             (SELECT COUNT(*)::int FROM courses c
               WHERE c.feedback_template_id = ft.id) AS course_count,
             (SELECT COUNT(*)::int FROM course_feedback cf
               WHERE cf.template_id = ft.id
                 AND ${orgScope('cf', scope)})       AS response_count,
             ft.created_at, ft.updated_at
        FROM feedback_templates ft
       WHERE ft.id = ${templateId} AND ${orgScope('ft', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** The org's template with this key, or null. How a CATEGORY resolves. */
  async findTemplateByKey(
    scope: OrgScope,
    key: string,
  ): Promise<TemplateRow | null> {
    const rows = await this.db.all<TemplateRow>(sql`
      SELECT ft.id, ft.organization_id, ft.key, ft.name, ft.description,
             ft.is_system, ft.is_active,
             0 AS question_count, 0 AS course_count, 0 AS response_count,
             ft.created_at, ft.updated_at
        FROM feedback_templates ft
       WHERE ft.key = ${key} AND ${orgScope('ft', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** Does this org already use this key? Checked before insert so the caller
   *  gets a sentence rather than a constraint violation. */
  async keyExists(scope: OrgScope, key: string): Promise<boolean> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM feedback_templates ft
       WHERE ft.key = ${key} AND ${orgScope('ft', scope)}
    `);
    return (rows[0]?.n ?? 0) > 0;
  }

  async listQuestions(templateId: number): Promise<QuestionRow[]> {
    return this.db.all<QuestionRow>(sql`
      SELECT id, template_id, sort_order, question_type, prompt, options, is_required
        FROM feedback_template_questions
       WHERE template_id = ${templateId}
       ORDER BY sort_order, id
    `);
  }

  async createTemplate(
    scope: OrgScope,
    input: { key: string; name: string; description: string | null },
  ): Promise<number> {
    const rows = await this.db.all<{ id: number }>(sql`
      INSERT INTO feedback_templates (organization_id, key, name, description, is_system)
      VALUES (${scope.organizationId}, ${input.key}, ${input.name}, ${input.description}, 0)
      RETURNING id
    `);
    return rows[0].id;
  }

  async updateTemplate(
    scope: OrgScope,
    templateId: number,
    patch: { name: string; description: string | null; isActive: number },
  ): Promise<void> {
    await this.db.run(sql`
      UPDATE feedback_templates ft
         SET name = ${patch.name},
             description = ${patch.description},
             is_active = ${patch.isActive},
             updated_at = now()
       WHERE ft.id = ${templateId} AND ${orgScope('ft', scope)}
    `);
  }

  /**
   * Replace the whole question set in one transaction: delete, then one
   * multi-row insert (§7.1). The editor always resends the complete ordered
   * list, so a diff would be a slower route to the same rows.
   *
   * The delete cascades nothing — `course_feedback.answers` is keyed by the
   * OLD question ids and keeps them. That is the documented cost of a jsonb
   * answer document: an answer whose question has been rewritten is read back
   * as an orphan rather than silently re-labelled with the new wording, which
   * would put words in a learner's mouth.
   */
  async replaceQuestions(
    templateId: number,
    questions: {
      sortOrder: number;
      questionType: string;
      prompt: string;
      options: string[] | null;
      isRequired: boolean;
    }[],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .delete(feedbackTemplateQuestions)
        .where(sql`${feedbackTemplateQuestions.templateId} = ${templateId}`);
      if (questions.length === 0) return;
      await tx.insert(feedbackTemplateQuestions).values(
        questions.map((q) => ({
          templateId,
          sortOrder: q.sortOrder,
          questionType: q.questionType,
          prompt: q.prompt,
          options: q.options,
          isRequired: q.isRequired ? 1 : 0,
        })),
      );
    });
    await this.db.run(sql`
      UPDATE feedback_templates SET updated_at = now() WHERE id = ${templateId}
    `);
  }

  /** Courses pointing at this template drop back to their category default
   *  (ON DELETE SET NULL), and responses keep their answers (also SET NULL). */
  async deleteTemplate(scope: OrgScope, templateId: number): Promise<void> {
    await this.db.run(sql`
      DELETE FROM feedback_templates ft
       WHERE ft.id = ${templateId} AND ${orgScope('ft', scope)}
    `);
  }

  /** Templates the admin's course form may offer: this org's active ones. */
  async listSelectable(scope: OrgScope): Promise<
    { id: number; key: string; name: string; is_system: number }[]
  > {
    return this.db.all<{
      id: number;
      key: string;
      name: string;
      is_system: number;
    }>(sql`
      SELECT ft.id, ft.key, ft.name, ft.is_system
        FROM feedback_templates ft
       WHERE ${orgScope('ft', scope)} AND ft.is_active = 1
       ORDER BY ft.is_system DESC, ft.name
    `);
  }

  /* ───────────────────────────── The course ──────────────────────────── */

  /**
   * The course's feedback configuration.
   *
   * `contentScope` on the course itself, because a platform-owned course IS
   * visible to the tenant and its learners must be able to rate it — the same
   * widening the certificate reads needed.
   */
  async findCourseConfig(
    scope: OrgScope,
    courseId: number,
  ): Promise<CourseFeedbackConfigRow | null> {
    const rows = await this.db.all<CourseFeedbackConfigRow>(sql`
      SELECT c.id, c.name, c.category, c.session_id,
             c.feedback_enabled, c.feedback_template_id
        FROM courses c
       WHERE c.id = ${courseId}
         AND c.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** Is this course assigned to this learner? Their entitlement to rate it. */
  async learnerHasCourse(
    scope: OrgScope,
    courseId: number,
    userId: number,
  ): Promise<boolean> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n
        FROM user_course_assignments uca
       WHERE uca.course_id = ${courseId}
         AND uca.user_id = ${userId}
         AND ${orgScope('uca', scope)}
    `);
    return (rows[0]?.n ?? 0) > 0;
  }

  /**
   * Courses this learner has COMPLETED, that ask for feedback, and that they
   * have not answered yet.
   *
   * "Completed" is the same definition the rest of the product uses (§10.11):
   * at least one active lesson, and no active lesson left uncompleted. It is
   * written as EXISTS / NOT EXISTS so the whole thing stays one statement
   * rather than a count compared in JavaScript.
   *
   * Scopes, and they are not the same one (§10.12): the COURSE is content, so
   * org-or-platform; the learner's completion and their existing answer are
   * ACTIVITY, so each carries `organization_id` of its own. Without the
   * second, a shared course finished by somebody in another tenant would
   * satisfy the completion test for this learner.
   *
   * A session's companion training is excluded — it is rated through the
   * session (§10.7), and prompting for a course survey on it would offer the
   * wrong form for the wrong thing.
   */
  /**
   * Every course this learner has FINISHED that asks for feedback, answered
   * or not — `answered_at` is the difference.
   *
   * It used to exclude answered rows in SQL, which was right while the only
   * caller was the dashboard's "you still owe these". The Surveys module
   * shows both halves, and splitting one result is better than a second
   * near-identical query that could disagree with this one about what
   * "finished" means.
   */
  /**
   * Points each of this learner's course feedback forms actually paid, by
   * course id, read from THE points ledger (point-events.sql.ts) so the
   * surveys page's "points earned" equals the leaderboard's figure: 0 while
   * points were paused or the rule was off, the value in force when it was
   * sent otherwise. A ledger feedback event is matched to its form by user,
   * time sent and course name (the ledger keeps no course id for feedback,
   * so course cards do not count it as course points).
   */
  async feedbackPointsByCourse(scope: OrgScope, userId: number): Promise<Map<number, number>> {
    const rows = await this.db.all<{ course_id: number; points: number }>(sql`
      SELECT f.course_id, COALESCE(MAX(ev.points), 0)::int AS points
        FROM course_feedback f
        JOIN courses c ON c.id = f.course_id
        LEFT JOIN ${pointEventsSql(scope, userId)} ev
          ON ev.rule = 'feedback_submitted' AND ev.user_id = f.user_id
         AND ev.earned_at = f.created_at AND ev.detail = c.name
       WHERE f.user_id = ${userId} AND ${orgScope('f', scope)}
       GROUP BY f.course_id
    `);
    return new Map(rows.map((r) => [Number(r.course_id), Number(r.points)]));
  }

  async feedbackCoursesForLearner(
    scope: OrgScope,
    userId: number,
  ): Promise<
    {
      id: number;
      name: string;
      category: string | null;
      thumbnail_url: string | null;
      feedback_enabled: number;
      feedback_template_id: number | null;
      session_id: number | null;
      completed_at: string | null;
      /** When this learner answered. NULL means the form is still owed. */
      answered_at: string | null;
    }[]
  > {
    return this.db.all(sql`
      SELECT c.id,
             c.name,
             c.category,
             c.thumbnail_url,
             c.feedback_enabled,
             c.feedback_template_id,
             c.session_id,
             -- The course's completion (course-complete.sql.ts), else the
             -- last lesson.
             COALESCE(${courseCompletedAtSql(sql`c.id`, sql`${userId}::int`)},
             (SELECT MAX(ulc.completed_at)
                FROM user_lesson_completions ulc
                JOIN lessons l ON l.id = ulc.lesson_id
                JOIN course_modules cm ON cm.id = l.module_id
               WHERE cm.course_id = c.id
                 AND ulc.user_id = ${userId}
                 AND ${orgScope('ulc', scope)})) AS completed_at,
             -- created_at, because the answer is an upsert (§10.24) and this
             -- table keeps no second stamp: it is when they first answered.
             (SELECT cf.created_at FROM course_feedback cf
               WHERE cf.course_id = c.id AND cf.user_id = ${userId}
                 AND ${orgScope('cf', scope)}
               LIMIT 1) AS answered_at
        FROM user_course_assignments uca
        JOIN courses c ON c.id = uca.course_id
       WHERE uca.user_id = ${userId}
         AND ${orgScope('uca', scope)}
         AND c.session_id IS NULL
         AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL
         AND c.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
         AND (
         -- Already answered: always listed, so "Already submitted" keeps
         -- every answer the learner gave (owner, 2026-12-03), even one given
         -- mid-course or on a course since archived or with feedback off.
         EXISTS (SELECT 1 FROM course_feedback cf
                  WHERE cf.course_id = c.id AND cf.user_id = ${userId}
                    AND ${orgScope('cf', scope)})
         OR (
         -- Owed: a live course with feedback on that the learner finished.
         c.is_active = 1
         AND c.archived_at IS NULL
         AND c.feedback_enabled = 1
         -- Finished: COMPLETED by the one definition (course-complete.sql.ts:
         -- certificate on or off, an 80% rule at 80%), or every lesson done.
         AND (${courseCompleteSql(sql`c.id`, sql`${userId}::int`)} OR (EXISTS (
           SELECT 1 FROM lessons l
             JOIN course_modules cm ON cm.id = l.module_id
            WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1
         )
         AND NOT EXISTS (
           SELECT 1 FROM lessons l
             JOIN course_modules cm ON cm.id = l.module_id
            WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1
              AND NOT EXISTS (
                SELECT 1 FROM user_lesson_completions ulc
                 WHERE ulc.lesson_id = l.id AND ulc.user_id = ${userId}
                   AND ${orgScope('ulc', scope)}
              )
         )))
         ))
       ORDER BY completed_at DESC NULLS LAST, c.name
    `);
  }

  /* ──────────────────────────── Responses ────────────────────────────── */

  /**
   * One learner's own answer, for re-opening the form on what they actually
   * saved rather than on blank.
   */
  async findResponse(
    scope: OrgScope,
    courseId: number,
    userId: number,
  ): Promise<{
    id: number;
    template_id: number | null;
    answers: Record<string, unknown>;
    created_at: string;
  } | null> {
    const rows = await this.db.all<{
      id: number;
      template_id: number | null;
      answers: Record<string, unknown>;
      created_at: string;
    }>(sql`
      SELECT cf.id, cf.template_id, cf.answers, cf.created_at
        FROM course_feedback cf
       WHERE cf.course_id = ${courseId}
         AND cf.user_id = ${userId}
         AND ${orgScope('cf', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * Upsert. Returns whether the row was NEW — the caller notifies only on a
   * first submission, because an admin whose bell rang on every edit would
   * learn to ignore it (§10.18).
   */
  async upsertResponse(input: {
    scope: OrgScope;
    courseId: number;
    userId: number;
    templateId: number | null;
    answers: Record<string, unknown>;
  }): Promise<{ id: number; created: boolean }> {
    const rows = await this.db.all<{ id: number; created: boolean }>(sql`
      INSERT INTO course_feedback (organization_id, course_id, user_id, template_id, answers)
      VALUES (${input.scope.organizationId}, ${input.courseId}, ${input.userId},
              ${input.templateId}, ${JSON.stringify(input.answers)}::jsonb)
      ON CONFLICT (course_id, user_id) DO UPDATE
            SET answers = EXCLUDED.answers,
                template_id = EXCLUDED.template_id
      RETURNING id, (xmax = 0) AS created
    `);
    return rows[0];
  }

  /**
   * The admin's responses list. Names the author — the owner's rule is
   * "anonymous to everyone except the admin", and this is the only read that
   * selects `user_id`.
   */
  async listResponses(
    scope: OrgScope,
    filters: {
      courseId?: number;
      templateId?: number;
      limit: number;
      offset: number;
    },
  ): Promise<ResponseRow[]> {
    return this.db.all<ResponseRow>(sql`
      SELECT cf.id,
             cf.course_id,
             c.name  AS course_name,
             cf.template_id,
             ft.name AS template_name,
             cf.user_id,
             TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS learner_name,
             u.email AS learner_email,
             u.department,
             cf.answers,
             cf.created_at
        FROM course_feedback cf
        JOIN courses c ON c.id = cf.course_id
        JOIN users u   ON u.id = cf.user_id
   LEFT JOIN feedback_templates ft ON ft.id = cf.template_id
       WHERE ${orgScope('cf', scope)}
         ${this.optionalEq('cf.course_id', filters.courseId)}
         ${this.optionalEq('cf.template_id', filters.templateId)}
       ORDER BY cf.created_at DESC
       LIMIT ${filters.limit} OFFSET ${filters.offset}
    `);
  }

  async countResponses(
    scope: OrgScope,
    filters: { courseId?: number; templateId?: number },
  ): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n
        FROM course_feedback cf
       WHERE ${orgScope('cf', scope)}
         ${this.optionalEq('cf.course_id', filters.courseId)}
         ${this.optionalEq('cf.template_id', filters.templateId)}
    `);
    return rows[0]?.n ?? 0;
  }

  /**
   * Courses that have at least one response, with how many — the filter the
   * admin page's course dropdown offers. Reduced from the same table the
   * list reads, so the dropdown cannot name a course with nothing behind it.
   */
  async responsesByCourse(
    scope: OrgScope,
  ): Promise<{ course_id: number; course_name: string; responses: number }[]> {
    return this.db.all<{
      course_id: number;
      course_name: string;
      responses: number;
    }>(sql`
      SELECT cf.course_id, c.name AS course_name, COUNT(*)::int AS responses
        FROM course_feedback cf
        JOIN courses c ON c.id = cf.course_id
       WHERE ${orgScope('cf', scope)}
       GROUP BY cf.course_id, c.name
       ORDER BY responses DESC, c.name
    `);
  }

  /**
   * Every feedback row for a course, for the learner-facing reviews panel.
   *
   * ACTIVITY, so `orgScope` (§10.12) — the course may be platform-owned and
   * shared, but the opinions counted against it belong to one tenant, and a
   * learner must never see another organization's reviews of a global course.
   *
   * Selects only the author's first name and the initial of their surname
   * (see `ReviewRow`). Newest first, the product's usual order for a list of
   * opinions. The service turns the rating/text answers into stars + a comment.
   */
  async courseReviewRows(
    scope: OrgScope,
    courseId: number,
  ): Promise<ReviewRow[]> {
    return this.db.all<ReviewRow>(sql`
      SELECT cf.id,
             cf.template_id,
             cf.answers,
             cf.created_at,
             NULLIF(TRIM(COALESCE(u.first_name, '')), '')                AS first_name,
             NULLIF(UPPER(LEFT(TRIM(COALESCE(u.last_name, '')), 1)), '') AS last_initial
        FROM course_feedback cf
        JOIN users u ON u.id = cf.user_id
       WHERE cf.course_id = ${courseId}
         AND ${orgScope('cf', scope)}
       ORDER BY cf.created_at DESC
    `);
  }

  /** `AND <col> = <value>`, or nothing. Keeps the three filtered reads above
   *  from each growing their own branch of string building. */
  private optionalEq(column: string, value: number | undefined): SQL {
    if (value === undefined) return sql``;
    const [table, col] = column.split('.');
    return sql` AND ${sql.identifier(table)}.${sql.identifier(col)} = ${value}`;
  }

  /**
   * 0034's two seed statements, narrowed to one organization. KEEP IN STEP
   * WITH 0034 — that migration still seeds on boot, and the two must produce
   * the same forms. Idempotent by UNIQUE (organization_id, key) and the
   * NOT EXISTS on questions, exactly as the migration is.
   */
  async seedSystemTemplates(organizationId: number): Promise<void> {
    await this.db.run(sql`
      INSERT INTO feedback_templates (organization_id, key, name, description, is_system)
      SELECT ${organizationId}, t.key, t.name, t.description, 1
        FROM (VALUES
          ('standard',   'Standard course feedback',
           'The default for every category that has no template of its own, and for any course an admin points at it.'),
          ('technical',  'Technical course feedback',
           'Attached automatically to courses in the Technical category.'),
          ('compliance', 'Compliance course feedback',
           'Attached automatically to courses in the Compliance category.')
        ) AS t(key, name, description)
      ON CONFLICT (organization_id, key) DO NOTHING
    `);
    await this.db.run(sql`
      INSERT INTO feedback_template_questions (template_id, sort_order, question_type, prompt, options, is_required)
      SELECT ft.id, q.sort_order, q.question_type, q.prompt, q.options::jsonb, q.is_required
        FROM feedback_templates ft
        JOIN (VALUES
          ('standard',   1, 'rating', 'Overall, how would you rate this course?',                NULL, 1),
          ('standard',   2, 'rating', 'How would you rate the quality of the content?',          NULL, 1),
          ('standard',   3, 'yesno',  'Would you recommend this course to a colleague?',         NULL, 0),
          ('standard',   4, 'text',   'What did you find most valuable?',                        NULL, 0),
          ('standard',   5, 'text',   'What could be improved?',                                 NULL, 0),
          ('technical',  1, 'rating', 'Overall, how would you rate this course?',                NULL, 1),
          ('technical',  2, 'rating', 'How would you rate the depth of the technical content?',  NULL, 1),
          ('technical',  3, 'likert', 'The examples and exercises reflected real work.',         NULL, 0),
          ('technical',  4, 'choice', 'Was the level right for you?',
             '["Too basic","About right","Too advanced"]', 0),
          ('technical',  5, 'text',   'Which topic would you like covered in more depth?',       NULL, 0),
          ('compliance', 1, 'rating', 'Overall, how would you rate this training?',              NULL, 1),
          ('compliance', 2, 'likert', 'The training made my responsibilities clear.',            NULL, 1),
          ('compliance', 3, 'choice', 'Do you know who to contact if you need to raise a concern?',
             '["Yes","I think so","No"]', 1),
          ('compliance', 4, 'yesno',  'Do you need any further support on this topic?',          NULL, 0),
          ('compliance', 5, 'text',   'Anything you would like to add?',                         NULL, 0)
        ) AS q(key, sort_order, question_type, prompt, options, is_required)
          ON q.key = ft.key
       WHERE ft.organization_id = ${organizationId}
         AND ft.is_system = 1
         AND NOT EXISTS (
           SELECT 1 FROM feedback_template_questions x WHERE x.template_id = ft.id
         )
    `);
  }
}
