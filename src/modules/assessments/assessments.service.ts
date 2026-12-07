import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';
import { CertificatesService } from '@/modules/certificates/certificates.service';
import { CompetenciesService } from '@/modules/competencies/competencies.service';
import { ActivityService } from '@/modules/activity/activity.service';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import { JourneyGateService } from '@/modules/journeys/journey-gate.service';
import { JourneysService } from '@/modules/journeys/journeys.service';
import {
  isAnswerCorrect,
  isOptionBacked,
  parseMatchingPairs,
  questionType,
} from '@/common/assessment-questions';

import { ImageStorageService } from '@/modules/media/storage/image-storage.service';

import { AssessmentsRepository } from './assessments.repository';
import type {
  AssessmentDto,
  QuestionDto,
  SubmitAttemptDto,
} from './dto/assessment.dto';
import { OverdueLockService } from '@/modules/due-date-extensions/overdue-lock.service';

@Injectable()
export class AssessmentsService {
  constructor(
    private readonly repository: AssessmentsRepository,
    private readonly certificates: CertificatesService,
    private readonly journeys: JourneysService,
    private readonly gate: JourneyGateService,
    /** Best-effort (§8.4) — `record` never throws. */
    private readonly activity: ActivityService,
    private readonly competencies: CompetenciesService,
    private readonly overdueLock: OverdueLockService,
  ) {}

  /* ── Admin ── */

  async listAll(scope: OrgScope) {
    const rows = (await this.repository.listAll(scope)) as Record<string, unknown>[];
    return {
      assessments: rows.map((row) => ({
        ...row,
        is_active: Number(row.is_active) === 1,
      })),
    };
  }

  async listByCourse(scope: OrgScope, courseId: number) {
    return { assessments: await this.repository.listByCourse(scope, courseId) };
  }

  async create(
    scope: OrgScope,
    courseId: number,
    dto: AssessmentDto,
    actor?: AuthenticatedUser,
  ) {
    // A foreign course id must 404 rather than let an assessment be created
    // that claims this org while pointing at another org's course (§5.3).
    if (!(await this.repository.courseExists(scope, courseId))) {
      throw new NotFoundException('Course not found');
    }

    const link = await this.resolveLink(scope, courseId, dto);

    const assessment = await this.repository.createAssessment({
      organizationId: scope.organizationId,
      courseId,
      title: dto.title,
      description: dto.description ?? null,
      passingScore: dto.passing_score ?? 60,
      linkType: link.linkType,
      moduleId: link.moduleId,
      lessonId: link.lessonId,
    });

    await this.activity.record(scope, {
      type: 'assessment_created',
      detail: `Created "${dto.title}"`,
      actor: actor ?? null,
      subjectType: 'assessment',
      subjectId: assessment.id,
    });

    return { assessment };
  }

  /**
   * Attach/detach. Detaching hides the assessment from learners and stops new
   * attempts, but past attempts stay in the admin reports — and because course
   * completion keys off attached assessments, detaching one can make a course
   * completable that was not before.
   */
  async setAttached(scope: OrgScope, assessmentId: number, attached: boolean) {
    const assessment = await this.repository.setAttached(scope, assessmentId, attached);
    if (!assessment) throw new NotFoundException('Assessment not found');
    return { assessment, attached };
  }

  async update(scope: OrgScope, assessmentId: number, dto: AssessmentDto) {
    const current = await this.repository.findById(scope, assessmentId);
    if (!current) throw new NotFoundException('Assessment not found');

    // Omitted `link_type` keeps the current placement; sent, it is re-resolved
    // and re-validated against this course.
    const link =
      dto.link_type === undefined
        ? {
            linkType: current.linkType,
            moduleId: current.moduleId,
            lessonId: current.lessonId,
          }
        : await this.resolveLink(scope, current.courseId, dto);

    const assessment = await this.repository.updateAssessment(scope, assessmentId, {
      title: dto.title,
      description: dto.description ?? null,
      passingScore: dto.passing_score ?? 60,
      linkType: link.linkType,
      moduleId: link.moduleId,
      lessonId: link.lessonId,
      // Omitted means "leave the attachment alone" — editing a title must not
      // detach a live assessment as a side effect.
      isActive:
        dto.is_active === undefined
          ? current.isActive === 1
          : Boolean(dto.is_active),
    });
    if (!assessment) throw new NotFoundException('Assessment not found');
    return { assessment };
  }

  async remove(scope: OrgScope, assessmentId: number) {
    // A foreign or missing id answers 404, not a 200 that deleted nothing
    // (§5.3): the scoped delete alone cannot tell the two apart.
    const assessment = await this.repository.findById(scope, assessmentId);
    if (!assessment) throw new NotFoundException('Assessment not found');
    await this.repository.deleteAssessment(scope, assessmentId);
    return { message: 'Assessment deleted' };
  }

  /** Admin view — includes the answer key. */
  async getForAdmin(scope: OrgScope, assessmentId: number) {
    const assessment = await this.repository.findById(scope, assessmentId);
    if (!assessment) throw new NotFoundException('Assessment not found');

    const [questions, options] = await Promise.all([
      this.repository.listQuestions(scope, assessmentId),
      this.repository.listOptionsForAssessment(scope, assessmentId, true),
    ]);

    return {
      // Shaped, not the raw Drizzle row: `findById` is a `.select()`, so it
      // hands back camelCase while every list of assessments is snake_case.
      // The learner's read already shapes its own (§8.1, and §10.10 for the
      // same defect on a course).
      assessment: {
        id: assessment.id,
        organization_id: assessment.organizationId,
        course_id: assessment.courseId,
        title: assessment.title,
        description: assessment.description,
        passing_score: assessment.passingScore,
        link_type: assessment.linkType,
        module_id: assessment.moduleId,
        lesson_id: assessment.lessonId,
        is_active: assessment.isActive,
        created_at: assessment.createdAt,
      },
      questions: this.attachOptions(questions, options),
    };
  }

  /**
   * A question picture must be one this server stored from the question-image
   * upload: it ends up as an image `src` for learners, so a pasted
   * `javascript:` or foreign URL is refused.
   */
  private assertQuestionImage(url: string | null | undefined) {
    if (url == null) return;
    if (!ImageStorageService.isStoredThumbnail(url)) {
      throw new BadRequestException(
        'image_url must be a picture uploaded through the question image upload.',
      );
    }
  }

  async addQuestion(scope: OrgScope, assessmentId: number, dto: QuestionDto) {
    this.assertQuestionImage(dto.image_url);
    // A foreign assessment id must 404 rather than let a question be created
    // against it (§5.3).
    const assessment = await this.repository.findById(scope, assessmentId);
    if (!assessment) throw new NotFoundException('Assessment not found');

    const questionKind = this.assertQuestionShape(dto);

    const sortOrder = await this.repository.nextQuestionSortOrder(
      scope,
      assessmentId,
    );
    const question = await this.repository.createQuestion({
      organizationId: scope.organizationId,
      assessmentId,
      questionText: dto.question_text,
      questionType: questionKind,
      correctAnswer: isOptionBacked(questionKind)
        ? null
        : (dto.correct_answer ?? null),
      marks: dto.marks || 1,
      sortOrder,
      explanation: dto.explanation ?? null,
      imageUrl: dto.image_url ?? null,
    });

    // Only the options-backed types have options; writing an empty set for the
    // others would leave rows nothing reads.
    if (isOptionBacked(questionKind)) {
      await this.repository.replaceOptions(scope, question.id, dto.options ?? []);
    }

    return {
      question: this.attachOptions(
        [question],
        await this.repository.listOptionsForQuestion(scope, question.id),
      )[0],
    };
  }

  async updateQuestion(scope: OrgScope, questionId: number, dto: QuestionDto) {
    this.assertQuestionImage(dto.image_url);
    const questionKind = this.assertQuestionShape(dto);

    const outcome = await this.repository.updateQuestionWithOptions(
      scope,
      questionId,
      {
        questionText: dto.question_text,
        questionType: questionKind,
        correctAnswer: isOptionBacked(questionKind)
          ? null
          : (dto.correct_answer ?? null),
        marks: dto.marks || 1,
        explanation: dto.explanation,
        imageUrl: dto.image_url,
      },
      // Cleared when not options-backed: changing a multiple choice into a
      // fill-in-the-blank must not leave its old options behind.
      isOptionBacked(questionKind) ? (dto.options ?? []) : [],
    );
    if (outcome.status === 'not-found') throw new NotFoundException('Question not found');
    if (outcome.status === 'options-in-use') {
      throw new ConflictException(
        `Learners have already picked some of this question's options, so it needs at least ${outcome.inUse} options. Edit the wording instead of removing them, or add a new question.`,
      );
    }
    const question = await this.repository.getQuestion(scope, questionId);

    return {
      question: this.attachOptions(
        [question],
        await this.repository.listOptionsForQuestion(scope, questionId),
      )[0],
    };
  }

  async removeQuestion(scope: OrgScope, questionId: number) {
    // Answers pin the question (no cascade, so a learner's attempt history
    // keeps its questions). Deleting it used to be a 500; say why instead.
    // Another organization's question stays a silent no-op, as before, so the
    // check below cannot reveal that it exists.
    if (!(await this.repository.getQuestion(scope, questionId))) {
      return { message: 'Question deleted' };
    }
    if ((await this.repository.countAnswersForQuestion(questionId)) > 0) {
      throw new ConflictException(
        'Learners have already answered this question, so it cannot be deleted. Switch the assessment off and build a new one, or edit the wording.',
      );
    }
    await this.repository.deleteQuestion(scope, questionId);
    return { message: 'Question deleted' };
  }

  /* ── Learner ── */

  async listForLearner(scope: OrgScope, userId: number) {
    const [rows, attempts] = await Promise.all([
      this.repository.listForLearner(scope, userId),
      this.repository.attemptsForLearner(scope, userId),
    ]);

    const attemptsByAssessment = new Map<number, typeof attempts>();
    for (const attempt of attempts) {
      const key = Number(attempt.assessment_id);
      const list = attemptsByAssessment.get(key);
      if (list) list.push(attempt);
      else attemptsByAssessment.set(key, [attempt]);
    }

    return {
      assessments: rows.map((row) => {
        const own = attemptsByAssessment.get(Number(row.id)) ?? [];
        const totalLessons = Number(row.total_lessons);
        const completedLessons = Number(row.completed_lessons);

        return {
          id: row.id,
          title: row.title,
          description: row.description,
          passing_score: row.passing_score,
          questions_count: Number(row.questions_count),
          attempt_count: Number(row.attempt_count),
          best_score: row.best_score !== null ? Number(row.best_score) : null,
          course_id: row.course_id,
          course_name: row.course_name,
          // An assessment unlocks only once every lesson in the course is done.
          is_unlocked: totalLessons > 0 && completedLessons === totalLessons,
          has_passed: own.some((attempt) => Number(attempt.is_passed) === 1),
          last_attempt: own[0] ?? null,
          attempts: own,
        };
      }),
    };
  }

  /** Learner view — options are returned WITHOUT the answer key. */
  async getForLearner(scope: OrgScope, assessmentId: number, userId: number) {
    const assessment = await this.repository.findActiveWithCourse(
      scope,
      assessmentId,
    );
    if (!assessment) throw new NotFoundException('Assessment not found');

    await this.assertAssigned(scope, userId, Number(assessment.course_id));
    await this.overdueLock.assertNotLocked(scope, userId, Number(assessment.course_id));

    const [questions, options, attemptCount] = await Promise.all([
      this.repository.listQuestions(scope, assessmentId),
      this.repository.listOptionsForAssessment(scope, assessmentId, false),
      this.repository.countAttempts(scope, userId, assessmentId),
    ]);

    return {
      assessment,
      questions: this.attachOptions(questions, options).map((question) =>
        this.forLearner(question),
      ),
      attempt_count: attemptCount,
    };
  }

  async listAttempts(scope: OrgScope, assessmentId: number, userId: number) {
    return {
      attempts: await this.repository.attemptsFor(scope, userId, assessmentId),
    };
  }

  /** Grades server-side against the stored answer key. */
  async submitAttempt(
    scope: OrgScope,
    assessmentId: number,
    userId: number,
    dto: SubmitAttemptDto,
  ) {
    const assessment = await this.repository.findActiveWithCourse(
      scope,
      assessmentId,
    );
    if (!assessment) throw new NotFoundException('Assessment not found');

    const courseId = Number(assessment.course_id);
    await this.assertAssigned(scope, userId, courseId);
    // Passing an assessment completes a course, which can advance a journey —
    // so a locked course's assessment must be refused like its lessons.
    await this.gate.assertUnlocked(scope, userId, courseId);
    await this.overdueLock.assertNotLocked(scope, userId, courseId);

    const key = await this.repository.answerKey(scope, assessmentId);

    const { scored, score } = this.gradeAnswers(key, dto.answers);

    const total = key.length;
    const percentage = total > 0 ? Math.round((score / total) * 100) : 0;
    const passingScore = Number(assessment.passing_score);
    const isPassed = percentage >= passingScore ? 1 : 0;

    const attemptId = await this.repository.recordAttempt(scope, {
      userId,
      assessmentId,
      score,
      totalQuestions: total,
      percentage,
      isPassed,
      answers: scored.map(({ question_id, selected_option_id, is_correct }) => ({
        question_id,
        selected_option_id,
        is_correct,
      })),
    });

    // Passing can complete the course. Best-effort — never breaks the attempt.
    if (isPassed === 1) {
      await this.certificates.autoIssue(scope, userId, courseId);
      // Passing the assessment can be what finishes the course, and the
      // course can be the last step of a journey (spec §4.2).
      await this.journeys.onCourseProgress(scope, userId, courseId);
      // Record any competencies the course imparts (spec ai-insights.md).
      await this.competencies.onCourseCompleted(scope, userId, courseId);
    }

    return {
      result: {
        attempt_id: attemptId,
        score,
        total_questions: total,
        percentage,
        is_passed: isPassed === 1,
        passing_score: passingScore,
        questions_review: this.reviewOf(key, scored),
      },
    };
  }

  /* ── Helpers ── */

  /**
   * Grades a set of answers against the answer key: the one rule both a real
   * attempt and the Admin preview attempt (§10.64) use, so a preview scores
   * exactly as a learner would be scored.
   */
  private gradeAnswers(
    key: Awaited<ReturnType<AssessmentsRepository['answerKey']>>,
    answers: SubmitAttemptDto['answers'],
  ) {
    let score = 0;
    // question_id and selected_option_id arrive in the request body, and both
    // are SINGLE-column foreign keys — the composite set deliberately excludes
    // the activity/content edge (§3.5), so the database would accept another
    // organization's ids and persist a cross-org reference inside this
    // tenant's own answer rows. `key` is already scoped, so an id absent from
    // it is either fabricated or someone else's: drop the answer rather than
    // store it. Same class as the lessons.scorm_package_id fix.
    //
    // One answer per question: a repeated question_id keeps the first.
    const seen = new Set<number>();
    const scored = answers
      .filter((answer) => {
        if (seen.has(answer.question_id)) return false;
        seen.add(answer.question_id);
        return key.some((q) => Number(q.id) === answer.question_id);
      })
      .map((answer) => {
        const question = key.find((q) => Number(q.id) === answer.question_id)!;
        // An option id must belong to the question it was submitted against,
        // or it is discarded too — a foreign option would score as wrong
        // anyway, but it would still be written.
        const own = new Set(question.option_ids.map(Number));
        const submitted = [
          ...(answer.selected_option_id != null ? [answer.selected_option_id] : []),
          ...(answer.selected_option_ids ?? []),
        ];
        const selectedIds = [...new Set(submitted.filter((id) => own.has(Number(id))))];
        const isCorrect = isAnswerCorrect(
          {
            question_type: question.question_type,
            correct_answer: question.correct_answer,
            correct_option_ids: question.correct_option_ids ?? [],
          },
          {
            selected_option_ids: selectedIds,
            answer: answer.answer ?? null,
            pairs: answer.pairs ?? null,
          },
        )
          ? 1
          : 0;
        if (isCorrect) score++;
        return {
          question_id: answer.question_id,
          // The answer row holds one option. A multi-select keeps its first
          // choice there; its correctness is in is_correct either way.
          selected_option_id: selectedIds[0] ?? null,
          selected_option_ids: selectedIds,
          is_correct: isCorrect,
        };
      });

    return { scored, score };
  }

  /** The per-question review shown after an attempt, real or preview. */
  private reviewOf(
    key: Awaited<ReturnType<AssessmentsRepository['answerKey']>>,
    scored: ReturnType<AssessmentsService['gradeAnswers']>['scored'],
  ) {
    return key.map((question) => {
      const answer = scored.find(
        (a) => a.question_id === Number(question.id),
      );
      return {
        question_id: question.id,
        question_text: question.question_text,
        question_type: question.question_type,
        correct_option_id: question.correct_option_id,
        correct_option_ids: question.correct_option_ids ?? [],
        selected_option_id: answer?.selected_option_id ?? null,
        selected_option_ids: answer?.selected_option_ids ?? [],
        // The expected answer, shown once the attempt is in (the option
        // types already reveal correct_option_id the same way).
        correct_answer: isOptionBacked(question.question_type)
          ? null
          : question.correct_answer,
        // Revealed with the result, like the correct answer.
        explanation: question.explanation ?? null,
        is_correct: answer?.is_correct === 1,
      };
    });
  }

  /* ── Admin preview (§10.64) ── */

  /**
   * An assessment as a learner is shown it (no answer key), for the Admin
   * course preview. Scoped read only: no assignment needed.
   */
  async previewForAdmin(scope: OrgScope, assessmentId: number) {
    const assessment = await this.repository.findWithCourseForPreview(scope, assessmentId);
    if (!assessment) throw new NotFoundException('Assessment not found');
    const [questions, options] = await Promise.all([
      this.repository.listQuestions(scope, assessmentId),
      this.repository.listOptionsForAssessment(scope, assessmentId, false),
    ]);
    return {
      assessment,
      questions: this.attachOptions(questions, options).map((question) =>
        this.forLearner(question),
      ),
      attempt_count: 0,
      preview: true,
    };
  }

  /**
   * Grades an Admin's preview attempt with the same rule as a real one and
   * returns the same result, but RECORDS NOTHING: no attempt row, no
   * certificate, no journey step, no skill, no points. `attempt_id` is null.
   */
  async previewAttempt(scope: OrgScope, assessmentId: number, dto: SubmitAttemptDto) {
    const assessment = await this.repository.findWithCourseForPreview(scope, assessmentId);
    if (!assessment) throw new NotFoundException('Assessment not found');
    const key = await this.repository.answerKey(scope, assessmentId);
    const { scored, score } = this.gradeAnswers(key, dto.answers);
    const total = key.length;
    const percentage = total > 0 ? Math.round((score / total) * 100) : 0;
    const passingScore = Number(assessment.passing_score);
    return {
      result: {
        attempt_id: null,
        score,
        total_questions: total,
        percentage,
        is_passed: percentage >= passingScore,
        passing_score: passingScore,
        questions_review: this.reviewOf(key, scored),
        preview: true,
      },
    };
  }


  /**
   * The learner's copy of a question: never the answer key. `correct_answer`
   * is the key for fill-in-the-blank and matching, so it is blanked; a
   * matching question instead lists its two sides, the right-hand side
   * sorted so its order gives nothing away.
   */
  private forLearner<T extends { question_type?: string; correct_answer: string | null }>(
    question: T,
  ) {
    const pairs =
      question.question_type === 'matching'
        ? parseMatchingPairs(question.correct_answer)
        : [];
    // `explanation` is withheld until the attempt is submitted (it can give
    // the answer away); it comes back in the result's `questions_review`.
    const { explanation: _withheld, ...rest } = question as T & { explanation?: unknown };
    return {
      ...rest,
      correct_answer: null,
      ...(question.question_type === 'matching'
        ? {
            match_left: pairs.map((pair) => pair.left),
            match_right: pairs
              .map((pair) => pair.right)
              .sort((a, b) => a.localeCompare(b)),
          }
        : {}),
    };
  }

  /**
   * Group options under their question, and emit the question in the
   * snake_case the API contract uses everywhere else (§8.1).
   *
   * The two halves arrive in different shapes and that is the trap: the
   * questions come from a Drizzle `.select()`, so their keys are the
   * TypeScript camelCase names, while the options come from raw SQL and are
   * already snake_case. Handing both straight out meant the builder read
   * `question.question_text` and got `undefined` — every question rendered
   * with a blank title. Same defect as the raw course row in §10.10, which is
   * why this maps rather than spreads.
   */
  private attachOptions(
    questions: {
      id: number;
      assessmentId?: number;
      questionText?: string;
      questionType?: string;
      correctAnswer?: string | null;
      marks?: number;
      sortOrder?: number;
      explanation?: string | null;
      imageUrl?: string | null;
    }[],
    options: (Record<string, unknown> & { question_id: number })[],
  ) {
    const byQuestion = new Map<number, unknown[]>();
    for (const option of options) {
      const key = Number(option.question_id);
      const list = byQuestion.get(key);
      if (list) list.push(option);
      else byQuestion.set(key, [option]);
    }

    return questions.map((question) => ({
      id: question.id,
      assessment_id: question.assessmentId,
      question_text: question.questionText,
      question_type: question.questionType,
      correct_answer: question.correctAnswer ?? null,
      marks: question.marks,
      sort_order: question.sortOrder,
      explanation: question.explanation ?? null,
      image_url: question.imageUrl ?? null,
      options: byQuestion.get(Number(question.id)) ?? [],
    }));
  }

  /**
   * Per-type question validation.
   *
   * The old rule — "at least one correct option" — was right for multiple
   * choice and impossible for the two types that have no options at all, so
   * it is now driven by the catalogue (`common/assessment-questions.ts`).
   * Returns the normalised question type so the caller stores exactly what
   * was validated.
   */
  /**
   * Where an assessment is attached, validated against the course it is on.
   *
   * Three things are checked, and each is a way the link could otherwise be a
   * lie: the target must exist, it must belong to THIS course (a module from
   * another course would attach the assessment to content the learner never
   * reaches on it), and it must be in this organization — `findModuleById`
   * and `findLessonById` are scoped, so a foreign id 404s rather than
   * silently linking across tenants.
   *
   * The ids are also CLEARED for the placements that do not use them, so a
   * 'course' assessment cannot keep a stale module_id from a previous edit and
   * show up under that module in the outline.
   */
  private async resolveLink(
    scope: OrgScope,
    courseId: number,
    dto: AssessmentDto,
  ): Promise<{
    linkType: string;
    moduleId: number | null;
    lessonId: number | null;
  }> {
    const linkType = dto.link_type ?? 'course';

    if (linkType === 'module') {
      if (dto.module_id == null) {
        throw new BadRequestException('Choose the module to attach this to.');
      }
      const module = await this.repository.findModuleInCourse(
        scope,
        courseId,
        dto.module_id,
      );
      if (!module) throw new NotFoundException('Module not found on this course');
      return { linkType, moduleId: module.id, lessonId: null };
    }

    if (linkType === 'lesson') {
      if (dto.lesson_id == null) {
        throw new BadRequestException('Choose the lesson to attach this to.');
      }
      const lesson = await this.repository.findLessonInCourse(
        scope,
        courseId,
        dto.lesson_id,
      );
      if (!lesson) throw new NotFoundException('Lesson not found on this course');
      return { linkType, moduleId: null, lessonId: lesson.id };
    }

    // 'course' (the final) and 'none' (not placed yet) both carry neither id.
    return { linkType, moduleId: null, lessonId: null };
  }

  private assertQuestionShape(dto: QuestionDto): string {
    const type = dto.question_type || 'mcq';

    if (!isOptionBacked(type)) {
      // fillblank / matching: the answer is the content, and a question with
      // no answer cannot be graded — it would silently mark every learner
      // wrong.
      if (!dto.correct_answer || !dto.correct_answer.trim()) {
        throw new BadRequestException(
          type === 'matching'
            ? 'Enter the matching pairs.'
            : 'Enter the expected answer.',
        );
      }
      return type;
    }

    const options = dto.options ?? [];
    if (options.length < 2) {
      throw new BadRequestException('At least 2 options required');
    }

    const meta = questionType(type);
    if (meta?.fixedOptions && options.length !== meta.fixedOptions.length) {
      throw new BadRequestException(
        `${meta.label} has exactly ${meta.fixedOptions.length} options.`,
      );
    }

    const correct = options.filter((option) => option.is_correct);
    if (correct.length === 0) {
      throw new BadRequestException('At least one correct option required');
    }
    // A single-answer question with two correct options is ungradeable: the
    // learner picks one, and the grader has no basis to call it right or wrong.
    if (!meta?.multipleCorrect && correct.length > 1) {
      throw new BadRequestException(
        'This question type allows only one correct option.',
      );
    }
    return type;
  }

  private async assertAssigned(
    scope: OrgScope,
    userId: number,
    courseId: number,
  ): Promise<void> {
    if (!(await this.repository.isAssignedToCourse(scope, userId, courseId))) {
      throw new ForbiddenException('Access denied');
    }
  }
}
