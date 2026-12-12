import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';
import {
  assessmentOptions,
  assessmentQuestions,
  assessments,
  userAssessmentAnswers,
  userAssessmentAttempts,
  userCourseAssignments,
} from '@/database/schema';

@Injectable()
export class AssessmentsRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * `scope` is first on every method here (and across the sibling modules): it
   * is required, security-relevant, reads like a context argument, and can
   * never collide with an optional or defaulted parameter that follows it.
   */

  /* ── Admin ── */

  async listAll(scope: OrgScope) {
    return this.db.all(sql`
      SELECT a.*, c.name AS course_name, COUNT(aq.id) AS question_count
      FROM assessments a
      JOIN courses c ON c.id = a.course_id
      LEFT JOIN assessment_questions aq ON aq.assessment_id = a.id
      WHERE ${contentScope('a', scope)}
      GROUP BY a.id, c.name
      ORDER BY a.created_at DESC
    `);
  }

  async listByCourse(scope: OrgScope, courseId: number) {
    return this.db.all(sql`
      SELECT a.*,
        (SELECT COUNT(*) FROM assessment_questions
         WHERE assessment_id = a.id) AS questions_count,
        -- ORG-SCOPED. The assessment itself is content and may be
        -- platform-owned (contentScope above), but an attempt is activity and
        -- belongs to one tenant. Unscoped, an admin's attempt count on a
        -- global assessment would include other tenants' sittings.
        (SELECT COUNT(*) FROM user_assessment_attempts t
         WHERE t.assessment_id = a.id AND ${orgScope('t', scope)}) AS attempts_count,
        (SELECT COALESCE(SUM(q.marks), 0) FROM assessment_questions q
         WHERE q.assessment_id = a.id) AS total_marks,
        -- The names behind link_type, so the row can say "Module: Week 1"
        -- without the caller fetching modules and lessons to look them up.
        cm.title AS module_title,
        l.title  AS lesson_title
      FROM assessments a
      LEFT JOIN course_modules cm ON cm.id = a.module_id
      LEFT JOIN lessons l ON l.id = a.lesson_id
      WHERE a.course_id = ${courseId} AND ${contentScope('a', scope)}
      ORDER BY
        -- Final last, unplaced first: the reading order of the page.
        CASE a.link_type WHEN 'none' THEN 0 WHEN 'lesson' THEN 1
                         WHEN 'module' THEN 2 ELSE 3 END,
        a.created_at
    `);
  }

  /**
   * A module on THIS course, in THIS organization — the guard behind attaching
   * an assessment to one. Both halves matter: org scoping stops a cross-tenant
   * link, and the course check stops an assessment being attached to a module
   * the learner never reaches on the course it belongs to.
   */
  async findModuleInCourse(scope: OrgScope, courseId: number, moduleId: number) {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT cm.id FROM course_modules cm
      WHERE cm.id = ${moduleId} AND cm.course_id = ${courseId}
        AND ${contentScope('cm', scope)}
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** The same, for a lesson. Reads `lessons.course_id` directly (0020). */
  async findLessonInCourse(scope: OrgScope, courseId: number, lessonId: number) {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT l.id FROM lessons l
      WHERE l.id = ${lessonId} AND l.course_id = ${courseId}
        AND ${contentScope('l', scope)}
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** Existence + ownership check for a course id supplied by the caller. */
  async courseExists(scope: OrgScope, courseId: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT id FROM courses
      WHERE id = ${courseId} AND ${contentScope('courses', scope)}
    `);
    return rows.length > 0;
  }

  async findById(scope: OrgScope, id: number) {
    const rows = await this.db
      .select()
      .from(assessments)
      .where(
        and(eq(assessments.id, id), eq(assessments.organizationId, scope.organizationId)),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * The Admin course preview's read (§10.64): like `findActiveWithCourse` but
   * a not-yet-Live assessment opens too, so it can be tried before it goes
   * live. Content scope, so Platform content previews as well.
   */
  async findWithCourseForPreview(scope: OrgScope, id: number) {
    const rows = await this.db.all<
      Record<string, unknown> & { course_id: number; passing_score: number }
    >(sql`
      SELECT a.*, c.name AS course_name
      FROM assessments a
      JOIN courses c ON c.id = a.course_id
      WHERE a.id = ${id} AND ${contentScope('a', scope)}
    `);
    return rows[0] ?? null;
  }

  async findActiveWithCourse(scope: OrgScope, id: number) {
    const rows = await this.db.all<
      Record<string, unknown> & { course_id: number; passing_score: number }
    >(sql`
      SELECT a.*, c.name AS course_name
      FROM assessments a
      JOIN courses c ON c.id = a.course_id
      WHERE a.id = ${id} AND a.is_active = 1 AND ${contentScope('a', scope)}
    `);
    return rows[0] ?? null;
  }

  /** Content: takes the OWNER's org — the owning course's org, `scope` here. */
  async createAssessment(input: {
    organizationId: number;
    courseId: number;
    title: string;
    description: string | null;
    passingScore: number;
    linkType: string;
    moduleId: number | null;
    lessonId: number | null;
  }) {
    const [created] = await this.db
      .insert(assessments)
      .values({
        organizationId: input.organizationId,
        courseId: input.courseId,
        title: input.title,
        description: input.description,
        passingScore: input.passingScore,
        linkType: input.linkType,
        moduleId: input.moduleId,
        lessonId: input.lessonId,
        // Detached on creation. An assessment is authored under a course but is
        // not delivered to anyone until an admin attaches it on the course's
        // Assessments tab — so a half-built quiz cannot reach a learner.
        //
        // WHERE it will sit (link_type above) and WHETHER it is live
        // (is_active) are separate on purpose: an admin places a quiz under a
        // module while writing it, and turns it on when the questions are done.
        isActive: 0,
      })
      .returning();
    return created;
  }

  async updateAssessment(
    scope: OrgScope,
    id: number,
    input: {
      title: string;
      description: string | null;
      passingScore: number;
      isActive: boolean;
      linkType: string;
      moduleId: number | null;
      lessonId: number | null;
    },
  ) {
    const [updated] = await this.db
      .update(assessments)
      .set({
        title: input.title,
        description: input.description,
        passingScore: input.passingScore,
        isActive: input.isActive ? 1 : 0,
        linkType: input.linkType,
        moduleId: input.moduleId,
        lessonId: input.lessonId,
      })
      .where(
        and(eq(assessments.id, id), eq(assessments.organizationId, scope.organizationId)),
      )
      .returning();
    return updated;
  }

  /**
   * Attaches or detaches an assessment from its course.
   *
   * `is_active` is the attachment flag. It already gates every learner-facing
   * read, the certificate completion snapshot and the reports, so attaching is
   * one column rather than a parallel concept those 22 queries would each have
   * to learn about.
   */
  async setAttached(scope: OrgScope, id: number, attached: boolean) {
    const [updated] = await this.db
      .update(assessments)
      .set({ isActive: attached ? 1 : 0 })
      .where(
        and(eq(assessments.id, id), eq(assessments.organizationId, scope.organizationId)),
      )
      .returning();
    return updated ?? null;
  }

  async deleteAssessment(scope: OrgScope, id: number): Promise<void> {
    await this.db
      .delete(assessments)
      .where(
        and(eq(assessments.id, id), eq(assessments.organizationId, scope.organizationId)),
      );
  }

  /* ── Questions & options ── */

  async listQuestions(scope: OrgScope, assessmentId: number) {
    return this.db
      .select()
      .from(assessmentQuestions)
      .where(
        and(
          eq(assessmentQuestions.assessmentId, assessmentId),
          eq(assessmentQuestions.organizationId, scope.organizationId),
        ),
      )
      .orderBy(asc(assessmentQuestions.sortOrder));
  }

  /**
   * All options for an assessment in one query. `includeAnswerKey` is false for
   * learner-facing reads — `is_correct` must never reach the browser before the
   * attempt is submitted, or the quiz answers are in the page payload.
   */
  async listOptionsForAssessment(
    scope: OrgScope,
    assessmentId: number,
    includeAnswerKey: boolean,
  ) {
    if (includeAnswerKey) {
      return this.db.all<Record<string, unknown> & { question_id: number }>(sql`
        SELECT ao.* FROM assessment_options ao
        JOIN assessment_questions aq ON aq.id = ao.question_id
        WHERE aq.assessment_id = ${assessmentId} AND ${contentScope('ao', scope)}
      `);
    }
    return this.db.all<Record<string, unknown> & { question_id: number }>(sql`
      SELECT ao.id, ao.option_text, ao.question_id FROM assessment_options ao
      JOIN assessment_questions aq ON aq.id = ao.question_id
      WHERE aq.assessment_id = ${assessmentId} AND ${contentScope('ao', scope)}
    `);
  }

  /**
   * Raw SQL, not a Drizzle `.select()`, so the keys match
   * `listOptionsForAssessment` above. A `.select()` here returned camelCase
   * while its sibling returned snake_case, so the same option arrived under
   * two different names depending on which read produced it.
   */
  async listOptionsForQuestion(scope: OrgScope, questionId: number) {
    return this.db.all<Record<string, unknown> & { question_id: number }>(sql`
      SELECT ao.* FROM assessment_options ao
      WHERE ao.question_id = ${questionId}
        AND ${contentScope('ao', scope)}
      ORDER BY ao.id
    `);
  }

  async nextQuestionSortOrder(scope: OrgScope, assessmentId: number): Promise<number> {
    const rows = await this.db.all<{ m: number | null }>(sql`
      SELECT MAX(sort_order) AS m FROM assessment_questions
      WHERE assessment_id = ${assessmentId}
        AND ${contentScope('assessment_questions', scope)}
    `);
    return Number(rows[0]?.m ?? 0) + 1;
  }

  /** Content: takes the OWNER's org — the owning assessment's org, `scope` here. */
  async createQuestion(input: {
    organizationId: number;
    assessmentId: number;
    questionText: string;
    questionType: string;
    correctAnswer: string | null;
    marks: number;
    sortOrder: number;
    explanation: string | null;
    imageUrl: string | null;
    modelAnswer?: string | null;
    maxLength?: number | null;
  }) {
    const [created] = await this.db
      .insert(assessmentQuestions)
      .values({
        organizationId: input.organizationId,
        assessmentId: input.assessmentId,
        questionText: input.questionText,
        questionType: input.questionType,
        correctAnswer: input.correctAnswer,
        marks: input.marks,
        sortOrder: input.sortOrder,
        explanation: input.explanation,
        imageUrl: input.imageUrl,
        modelAnswer: input.modelAnswer ?? null,
        maxLength: input.maxLength ?? null,
      })
      .returning();
    return created;
  }

  /** One question in the caller's organization, or null. */
  async getQuestion(scope: OrgScope, id: number) {
    const [row] = await this.db
      .select()
      .from(assessmentQuestions)
      .where(
        and(
          eq(assessmentQuestions.id, id),
          eq(assessmentQuestions.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * How many recorded answers point at this question. Counted across every
   * organization on purpose: the foreign key is global, so a Platform question
   * answered in another org still cannot be deleted. Only a number leaves here.
   */
  async countAnswersForQuestion(questionId: number): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(userAssessmentAnswers)
      .where(eq(userAssessmentAnswers.questionId, questionId));
    return Number(row?.n ?? 0);
  }

  /**
   * Edit a question and its options in ONE transaction, keeping the option
   * rows that learners have already picked.
   *
   * The old path deleted every option and re-inserted them, and ran outside a
   * transaction. Once a learner had answered, `user_assessment_answers`
   * pinned those option rows, the delete failed with a 500, and the question
   * text had already been saved: a half-edited question with the old options.
   *
   * Options are now matched BY POSITION and updated in place, new ones are
   * inserted, and surplus ones deleted only when nobody picked them. Removing
   * a picked option returns `{ status: 'options-in-use', inUse }` (the fewest
   * options the edit may leave) and rolls back.
   * Past attempts keep their own `is_correct`, so no score moves.
   */
  async updateQuestionWithOptions(
    scope: OrgScope,
    id: number,
    input: {
      questionText: string;
      questionType: string;
      correctAnswer: string | null;
      marks: number;
      /** undefined leaves the stored value alone, null clears it. */
      explanation?: string | null;
      imageUrl?: string | null;
      modelAnswer?: string | null;
      /** Free text's cap, or null for every other type. */
      maxLength: number | null;
    },
    options: { option_text: string; is_correct?: boolean; correct_position?: number | null }[],
  ): Promise<{ status: 'ok' | 'not-found' | 'options-in-use'; inUse?: number }> {
    class Rollback extends Error {
      constructor(readonly inUse: number) {
        super('options-in-use');
      }
    }
    try {
      return await this.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(assessmentQuestions)
          .set({
            questionText: input.questionText,
            questionType: input.questionType,
            correctAnswer: input.correctAnswer,
            marks: input.marks,
            ...(input.explanation !== undefined ? { explanation: input.explanation } : {}),
            ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl } : {}),
            ...(input.modelAnswer !== undefined ? { modelAnswer: input.modelAnswer } : {}),
            maxLength: input.maxLength,
          })
          .where(
            and(
              eq(assessmentQuestions.id, id),
              eq(assessmentQuestions.organizationId, scope.organizationId),
            ),
          )
          .returning({ id: assessmentQuestions.id });
        if (!updated) return { status: 'not-found' as const };

        const existing = await tx
          .select({
            id: assessmentOptions.id,
            // Spelled out: drizzle renders a lone-table column unqualified, and
            // inside this subquery a bare `id` would bind to the answers table.
            picked: sql<number>`(SELECT count(*)::int FROM user_assessment_answers uaa WHERE uaa.selected_option_id = assessment_options.id)`,
          })
          .from(assessmentOptions)
          .where(
            and(
              eq(assessmentOptions.questionId, id),
              eq(assessmentOptions.organizationId, scope.organizationId),
            ),
          )
          .orderBy(asc(assessmentOptions.id));

        const surplus = existing.slice(options.length);
        const pinned = surplus.filter((o) => Number(o.picked) > 0).length;
        if (pinned > 0) {
          // The fewest options the edit may leave: up to the last one picked.
          const lastPicked = existing.reduce((m, o, i) => (Number(o.picked) > 0 ? i : m), -1);
          throw new Rollback(lastPicked + 1);
        }

        for (let i = 0; i < Math.min(existing.length, options.length); i++) {
          await tx
            .update(assessmentOptions)
            .set({
              optionText: options[i].option_text.trim(),
              isCorrect: options[i].is_correct ? 1 : 0,
              correctPosition: options[i].correct_position ?? null,
            })
            .where(eq(assessmentOptions.id, existing[i].id));
        }
        if (options.length > existing.length) {
          await tx.insert(assessmentOptions).values(
            options.slice(existing.length).map((option) => ({
              organizationId: scope.organizationId,
              questionId: id,
              optionText: option.option_text.trim(),
              isCorrect: option.is_correct ? 1 : 0,
              correctPosition: option.correct_position ?? null,
            })),
          );
        }
        if (surplus.length > 0) {
          await tx.delete(assessmentOptions).where(
            sql`${assessmentOptions.id} IN (${sql.join(
              surplus.map((o) => sql`${o.id}`),
              sql`, `,
            )})`,
          );
        }
        return { status: 'ok' as const };
      });
    } catch (err) {
      if (err instanceof Rollback) return { status: 'options-in-use', inUse: err.inUse };
      throw err;
    }
  }

  async deleteQuestion(scope: OrgScope, id: number): Promise<void> {
    await this.db
      .delete(assessmentQuestions)
      .where(
        and(
          eq(assessmentQuestions.id, id),
          eq(assessmentQuestions.organizationId, scope.organizationId),
        ),
      );
  }

  /**
   * Bulk insert — one statement instead of one round trip per option.
   *
   * Content: takes the OWNER's org, `scope` here — the same org as the
   * question these options belong to (already verified by the caller).
   */
  async replaceOptions(
    scope: OrgScope,
    questionId: number,
    options: { option_text: string; is_correct?: boolean; correct_position?: number | null }[],
  ): Promise<void> {
    await this.db
      .delete(assessmentOptions)
      .where(
        and(
          eq(assessmentOptions.questionId, questionId),
          eq(assessmentOptions.organizationId, scope.organizationId),
        ),
      );

    if (options.length === 0) return;

    await this.db.insert(assessmentOptions).values(
      options.map((option) => ({
        organizationId: scope.organizationId,
        questionId,
        optionText: option.option_text.trim(),
        isCorrect: option.is_correct ? 1 : 0,
        correctPosition: option.correct_position ?? null,
      })),
    );
  }

  /* ── Learner ── */

  async isAssignedToCourse(scope: OrgScope, userId: number, courseId: number) {
    const rows = await this.db
      .select({ id: userCourseAssignments.id })
      .from(userCourseAssignments)
      .where(
        and(
          eq(userCourseAssignments.userId, userId),
          eq(userCourseAssignments.courseId, courseId),
          eq(userCourseAssignments.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Every assessment across the learner's assigned courses, with lesson-unlock
   * state and their own attempt stats. The legacy handler looped over courses
   * and then over assessments, issuing a query at each level.
   *
   * `a` is the query root; the correlated subqueries below are all anchored on
   * `a.id` / `a.course_id`, so they inherit tenancy from the outer predicate.
   */
  async listForLearner(scope: OrgScope, userId: number) {
    return this.db.all<{
      id: number;
      title: string;
      description: string | null;
      passing_score: number;
      course_id: number;
      course_name: string;
      questions_count: number;
      attempt_count: number;
      best_score: number | null;
      total_lessons: number;
      completed_lessons: number;
      completion_rule: unknown;
    }>(sql`
      SELECT a.id, a.title, a.description, a.passing_score,
             a.course_id, c.name AS course_name,
             -- The course's completion rule (0108): its lesson share is what
             -- unlocks the course's assessments, as on the course page.
             c.completion_rule,
             (SELECT COUNT(*) FROM assessment_questions
              WHERE assessment_id = a.id) AS questions_count,
             (SELECT COUNT(*) FROM user_assessment_attempts
              WHERE assessment_id = a.id AND user_id = ${userId}) AS attempt_count,
             -- A pending_review attempt's percentage is provisional (the
             -- auto-graded part only), so it is not a score yet (0111).
             (SELECT MAX(percentage) FROM user_assessment_attempts
              WHERE assessment_id = a.id AND user_id = ${userId}
                AND status = 'graded') AS best_score,
             (SELECT COUNT(*) FROM lessons l
              JOIN course_modules cm ON cm.id = l.module_id
              WHERE cm.course_id = a.course_id
                AND l.is_active = 1 AND cm.is_active = 1) AS total_lessons,
             (SELECT COUNT(*) FROM user_lesson_completions ulc
              JOIN lessons l ON l.id = ulc.lesson_id
              JOIN course_modules cm ON cm.id = l.module_id
              WHERE cm.course_id = a.course_id
                AND l.is_active = 1 AND cm.is_active = 1
                AND ulc.user_id = ${userId}) AS completed_lessons
      FROM assessments a
      JOIN courses c ON c.id = a.course_id AND c.is_active = 1
      JOIN user_course_assignments uca
        ON uca.course_id = a.course_id AND uca.user_id = ${userId}
      WHERE a.is_active = 1 AND ${contentScope('a', scope)}
      ORDER BY a.created_at
    `);
  }

  /** All of a learner's attempts across their assigned courses, one query. */
  async attemptsForLearner(scope: OrgScope, userId: number) {
    return this.db.all<{
      id: number;
      assessment_id: number;
      score: number;
      total_questions: number;
      percentage: number;
      is_passed: number;
      status: string;
      feedback: string | null;
      graded_at: string | null;
      submitted_at: string;
    }>(sql`
      SELECT t.id, t.assessment_id, t.score, t.total_questions,
             t.percentage, t.is_passed, t.status, t.feedback, t.graded_at,
             t.submitted_at
      FROM user_assessment_attempts t
      WHERE t.user_id = ${userId} AND ${orgScope('t', scope)}
      ORDER BY t.submitted_at DESC
    `);
  }

  async attemptsFor(scope: OrgScope, userId: number, assessmentId: number) {
    return this.db
      .select()
      .from(userAssessmentAttempts)
      .where(
        and(
          eq(userAssessmentAttempts.userId, userId),
          eq(userAssessmentAttempts.assessmentId, assessmentId),
          eq(userAssessmentAttempts.organizationId, scope.organizationId),
        ),
      )
      .orderBy(desc(userAssessmentAttempts.submittedAt));
  }

  /**
   * Has this learner ever passed this assessment? The answer key is revealed
   * only then (D9 of the AI tutor plan, 2026-12-12), so a failed attempt can't
   * be used to collect the answers for the next one.
   */
  async hasPassed(scope: OrgScope, userId: number, assessmentId: number): Promise<boolean> {
    const rows = await this.db.all<{ n: number | string }>(sql`
      SELECT COUNT(*) AS n FROM user_assessment_attempts
      WHERE user_id = ${userId} AND assessment_id = ${assessmentId}
        AND organization_id = ${scope.organizationId} AND is_passed = 1
    `);
    return Number(rows[0]?.n ?? 0) > 0;
  }

  async countAttempts(
    scope: OrgScope,
    userId: number,
    assessmentId: number,
  ): Promise<number> {
    const rows = await this.db.all<{ c: number }>(sql`
      SELECT COUNT(*) AS c FROM user_assessment_attempts
      WHERE assessment_id = ${assessmentId} AND user_id = ${userId}
        AND ${orgScope('user_assessment_attempts', scope)}
    `);
    return Number(rows[0]?.c ?? 0);
  }

  /** The answer key: one row per question with its correct option. */
  /**
   * The scored answer key. `option_ids` is carried so the service can discard
   * a submitted option that does not belong to its question: both ids arrive
   * in the request body and are single-column FKs, so the database would
   * otherwise accept another organization's (§3.5).
   */
  async answerKey(scope: OrgScope, assessmentId: number) {
    // LEFT JOIN: fill-in-the-blank and matching have no option rows and
    // carry their key in `correct_answer`; an inner join dropped them from
    // the key, so they could never be answered or counted.
    return this.db.all<{
      id: number;
      question_text: string;
      question_type: string;
      correct_answer: string | null;
      explanation: string | null;
      correct_option_id: number | null;
      correct_option_ids: number[];
      option_ids: number[];
      ordered_option_ids: number[];
      model_answer: string | null;
      max_length: number | null;
    }>(sql`
      SELECT aq.id, aq.question_text, aq.question_type, aq.correct_answer, aq.explanation,
             aq.model_answer, aq.max_length,
             MAX(ao.id) FILTER (WHERE ao.is_correct = 1) AS correct_option_id,
             COALESCE(array_agg(ao.id) FILTER (WHERE ao.is_correct = 1), '{}') AS correct_option_ids,
             COALESCE(array_agg(ao.id) FILTER (WHERE ao.id IS NOT NULL), '{}') AS option_ids,
             -- Ordering (0111): the right sequence, first item first.
             COALESCE(array_agg(ao.id ORDER BY ao.correct_position, ao.id)
                        FILTER (WHERE ao.correct_position IS NOT NULL), '{}') AS ordered_option_ids
      FROM assessment_questions aq
      LEFT JOIN assessment_options ao ON ao.question_id = aq.id
      WHERE aq.assessment_id = ${assessmentId} AND ${contentScope('aq', scope)}
      GROUP BY aq.id, aq.question_text, aq.question_type, aq.correct_answer, aq.explanation,
               aq.model_answer, aq.max_length, aq.sort_order
      ORDER BY aq.sort_order, aq.id
    `);
  }

  /**
   * Records an attempt and its per-question answers.
   *
   * Both tables are activity: `scope` is the submitting learner's own org.
   * `user_assessment_answers` carries no `user_id` of its own — its org comes
   * through the attempt it belongs to, which is exactly this `scope` (§3.3).
   */
  async recordAttempt(
    scope: OrgScope,
    input: {
      userId: number;
      assessmentId: number;
      score: number;
      totalQuestions: number;
      percentage: number;
      isPassed: number;
      /** `pending_review` when a free-text answer waits for a grader (0111). */
      status?: 'graded' | 'pending_review';
      answers: {
        question_id: number;
        selected_option_id: number | null;
        is_correct: number;
        answer_text?: string | null;
      }[];
    },
  ): Promise<number> {
    const [attempt] = await this.db
      .insert(userAssessmentAttempts)
      .values({
        organizationId: scope.organizationId,
        userId: input.userId,
        assessmentId: input.assessmentId,
        score: input.score,
        totalQuestions: input.totalQuestions,
        percentage: input.percentage,
        isPassed: input.isPassed,
        status: input.status ?? 'graded',
      })
      .returning({ id: userAssessmentAttempts.id });

    if (input.answers.length > 0) {
      // Bulk insert — the legacy code inserted one answer per round trip.
      await this.db.insert(userAssessmentAnswers).values(
        input.answers.map((answer) => ({
          organizationId: scope.organizationId,
          attemptId: attempt.id,
          questionId: answer.question_id,
          selectedOptionId: answer.selected_option_id,
          isCorrect: answer.is_correct,
          answerText: answer.answer_text ?? null,
        })),
      );
    }

    return attempt.id;
  }

  /* ── Grading free text (0111) ── */

  /**
   * The grading queue: this organization's attempts waiting in
   * `pending_review`, oldest first. The attempt is ACTIVITY (`orgScope`): a
   * platform assessment sat in another org never shows here.
   */
  async listPendingAttempts(
    scope: OrgScope,
    filter: { assessmentId?: number; courseId?: number },
  ) {
    return this.db.all<{
      id: number;
      assessment_id: number;
      assessment_public_id: string;
      assessment_title: string;
      course_id: number;
      course_public_id: string;
      course_name: string;
      user_id: number;
      first_name: string;
      last_name: string;
      email: string;
      score: number;
      total_questions: number;
      percentage: number;
      submitted_at: string;
      answers_to_grade: number;
    }>(sql`
      SELECT t.id, t.assessment_id, a.public_id AS assessment_public_id,
             a.title AS assessment_title, a.course_id,
             c.public_id AS course_public_id, c.name AS course_name,
             t.user_id, u.first_name, u.last_name, u.email,
             t.score, t.total_questions, t.percentage, t.submitted_at,
             (SELECT COUNT(*)::int FROM user_assessment_answers x
                JOIN assessment_questions q ON q.id = x.question_id
               WHERE x.attempt_id = t.id AND q.question_type = 'freetext') AS answers_to_grade
      FROM user_assessment_attempts t
      JOIN users u ON u.id = t.user_id
      JOIN assessments a ON a.id = t.assessment_id
      JOIN courses c ON c.id = a.course_id
      WHERE t.status = 'pending_review' AND ${orgScope('t', scope)}
        ${filter.assessmentId != null ? sql`AND t.assessment_id = ${filter.assessmentId}` : sql``}
        ${filter.courseId != null ? sql`AND a.course_id = ${filter.courseId}` : sql``}
      ORDER BY t.submitted_at, t.id
      LIMIT 500
    `);
  }

  /**
   * One attempt in this organization, with its assessment, course and
   * learner. `userId` narrows it to that learner's own (the learner review).
   */
  async findAttempt(scope: OrgScope, attemptId: number, userId?: number) {
    const rows = await this.db.all<{
      id: number;
      user_id: number;
      assessment_id: number;
      score: number;
      total_questions: number;
      percentage: number;
      is_passed: number;
      status: string;
      feedback: string | null;
      graded_by: number | null;
      graded_at: string | null;
      submitted_at: string;
      assessment_title: string;
      passing_score: number;
      course_id: number;
      course_name: string;
      first_name: string;
      last_name: string;
      email: string;
    }>(sql`
      SELECT t.id, t.user_id, t.assessment_id, t.score, t.total_questions,
             t.percentage, t.is_passed, t.status, t.feedback, t.graded_by,
             t.graded_at, t.submitted_at,
             a.title AS assessment_title, a.passing_score, a.course_id,
             c.name AS course_name,
             u.first_name, u.last_name, u.email
      FROM user_assessment_attempts t
      JOIN assessments a ON a.id = t.assessment_id
      JOIN courses c ON c.id = a.course_id
      JOIN users u ON u.id = t.user_id
      WHERE t.id = ${attemptId} AND ${orgScope('t', scope)}
        ${userId != null ? sql`AND t.user_id = ${userId}` : sql``}
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** Every question of the attempt's assessment beside the answer given to it, if any. */
  async attemptAnswers(scope: OrgScope, attemptId: number) {
    return this.db.all<{
      question_id: number;
      question_text: string;
      question_type: string;
      correct_answer: string | null;
      model_answer: string | null;
      max_length: number | null;
      explanation: string | null;
      answer_id: number | null;
      selected_option_id: number | null;
      answer_text: string | null;
      is_correct: number | null;
      feedback: string | null;
    }>(sql`
      SELECT q.id AS question_id, q.question_text, q.question_type,
             q.correct_answer, q.model_answer, q.max_length, q.explanation,
             x.id AS answer_id, x.selected_option_id, x.answer_text,
             x.is_correct, x.feedback
      FROM user_assessment_attempts t
      JOIN assessment_questions q ON q.assessment_id = t.assessment_id
      LEFT JOIN user_assessment_answers x
        ON x.attempt_id = t.id AND x.question_id = q.id
      WHERE t.id = ${attemptId} AND ${orgScope('t', scope)}
      ORDER BY q.sort_order, q.id
    `);
  }

  /**
   * Grades a `pending_review` attempt in ONE transaction: each free-text
   * answer's verdict and note, then the attempt's score, percentage, pass and
   * status from every answer row.
   *
   * The attempt update is conditional on `status = 'pending_review'`, so of
   * two graders racing on one attempt exactly one wins: the second's update
   * waits on the row lock, re-reads the committed `graded`, matches nothing
   * and rolls back its answer edits. Returns null in that case (and for a
   * missing attempt). The caller fires the completion side effects only on a
   * non-null result, which is what makes them fire once.
   */
  async gradeAttempt(
    scope: OrgScope,
    attemptId: number,
    input: {
      grades: { questionId: number; isCorrect: boolean; feedback: string | null }[];
      feedback: string | null;
      gradedBy: number;
      totalQuestions: number;
      passingScore: number;
    },
  ): Promise<{ score: number; percentage: number; is_passed: number; graded_at: string } | null> {
    class Lost extends Error {}
    try {
      return await this.db.transaction(async (tx) => {
        for (const grade of input.grades) {
          await tx
            .update(userAssessmentAnswers)
            .set({ isCorrect: grade.isCorrect ? 1 : 0, feedback: grade.feedback })
            .where(
              and(
                eq(userAssessmentAnswers.attemptId, attemptId),
                eq(userAssessmentAnswers.questionId, grade.questionId),
                eq(userAssessmentAnswers.organizationId, scope.organizationId),
              ),
            );
        }
        const [{ n }] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(userAssessmentAnswers)
          .where(
            and(
              eq(userAssessmentAnswers.attemptId, attemptId),
              eq(userAssessmentAnswers.isCorrect, 1),
            ),
          );
        const score = Number(n);
        const percentage =
          input.totalQuestions > 0 ? Math.round((score / input.totalQuestions) * 100) : 0;
        const isPassed = percentage >= input.passingScore ? 1 : 0;
        const [updated] = await tx
          .update(userAssessmentAttempts)
          .set({
            score,
            percentage,
            isPassed,
            status: 'graded',
            gradedBy: input.gradedBy,
            gradedAt: sql`now()`,
            feedback: input.feedback,
          })
          .where(
            and(
              eq(userAssessmentAttempts.id, attemptId),
              eq(userAssessmentAttempts.organizationId, scope.organizationId),
              eq(userAssessmentAttempts.status, 'pending_review'),
            ),
          )
          .returning({ gradedAt: userAssessmentAttempts.gradedAt });
        if (!updated) throw new Lost();
        return { score, percentage, is_passed: isPassed, graded_at: updated.gradedAt! };
      });
    } catch (err) {
      if (err instanceof Lost) return null;
      throw err;
    }
  }
}
