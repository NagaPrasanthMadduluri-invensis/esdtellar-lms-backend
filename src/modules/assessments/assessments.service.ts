import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';
import { lessonsRequired, storedCompletionRule } from '@/common/completion-rule';
import { CertificatesService } from '@/modules/certificates/certificates.service';
import { CompetenciesService } from '@/modules/competencies/competencies.service';
import { ActivityService } from '@/modules/activity/activity.service';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import { JourneyGateService } from '@/modules/journeys/journey-gate.service';
import { JourneysService } from '@/modules/journeys/journeys.service';
import {
  FREE_TEXT_DEFAULT_MAX_LENGTH,
  isAnswerCorrect,
  isOptionBacked,
  parseMatchingPairs,
  questionType,
  resolveOrderingPositions,
} from '@/common/assessment-questions';

import { ImageStorageService } from '@/modules/media/storage/image-storage.service';

import { AssessmentsRepository } from './assessments.repository';
import type {
  AssessmentDto,
  GradeAttemptDto,
  QuestionDto,
  SubmitAttemptDto,
} from './dto/assessment.dto';

/** What the repository stores for each option of a question. */
type OptionInput = { option_text: string; is_correct: boolean; correct_position: number | null };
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

    const { type: questionKind, options } = this.assertQuestionShape(dto);
    const freeText = questionKind === 'freetext';

    const sortOrder = await this.repository.nextQuestionSortOrder(
      scope,
      assessmentId,
    );
    const question = await this.repository.createQuestion({
      organizationId: scope.organizationId,
      assessmentId,
      questionText: dto.question_text,
      questionType: questionKind,
      correctAnswer: this.storedCorrectAnswer(questionKind, dto),
      marks: dto.marks || 1,
      sortOrder,
      explanation: dto.explanation ?? null,
      imageUrl: dto.image_url ?? null,
      // Free text only (0111); every other type stores neither.
      modelAnswer: freeText ? (dto.model_answer ?? null) : null,
      maxLength: freeText ? (dto.max_length ?? FREE_TEXT_DEFAULT_MAX_LENGTH) : null,
    });

    // Only the options-backed types have options; writing an empty set for the
    // others would leave rows nothing reads.
    if (isOptionBacked(questionKind)) {
      await this.repository.replaceOptions(scope, question.id, options);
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
    const { type: questionKind, options } = this.assertQuestionShape(dto);
    const freeText = questionKind === 'freetext';

    // Free text's cap: sent wins, omitted keeps the stored one (PUT never
    // resets a key it was not sent), and a question becoming free text with
    // none gets the default. Every other type stores none.
    let maxLength: number | null = null;
    if (freeText) {
      maxLength =
        dto.max_length ??
        (await this.repository.getQuestion(scope, questionId))?.maxLength ??
        FREE_TEXT_DEFAULT_MAX_LENGTH;
    }

    const outcome = await this.repository.updateQuestionWithOptions(
      scope,
      questionId,
      {
        questionText: dto.question_text,
        questionType: questionKind,
        correctAnswer: this.storedCorrectAnswer(questionKind, dto),
        marks: dto.marks || 1,
        explanation: dto.explanation,
        imageUrl: dto.image_url,
        // Omitted keeps it on a free-text question; any other type clears it.
        modelAnswer: freeText ? dto.model_answer : null,
        maxLength,
      },
      // Cleared when not options-backed: changing a multiple choice into a
      // fill-in-the-blank must not leave its old options behind.
      isOptionBacked(questionKind) ? options : [],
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
          // An assessment unlocks once the lessons the course's completion
          // rule asks for are done (every lesson without a rule, 80% under an
          // 80% rule), the same test as the course page's assessmentsUnlocked.
          is_unlocked: totalLessons > 0
            && completedLessons >= lessonsRequired(storedCompletionRule(row.completion_rule), totalLessons),
          has_passed: own.some((attempt) => Number(attempt.is_passed) === 1),
          // A free-text answer is waiting for a grader (0111).
          has_pending_review: own.some((attempt) => attempt.status === 'pending_review'),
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

    const { scored, score, pending } = this.gradeAnswers(key, dto.answers);

    const total = key.length;
    const percentage = total > 0 ? Math.round((score / total) * 100) : 0;
    const passingScore = Number(assessment.passing_score);
    // A free-text answer waits for a grader: until then the attempt is
    // neither passed nor failed, and score/percentage hold the auto-graded
    // part only (0111). Pass, fail and completion come from gradeAttempt.
    const isPassed = !pending && percentage >= passingScore ? 1 : 0;

    const attemptId = await this.repository.recordAttempt(scope, {
      userId,
      assessmentId,
      score,
      totalQuestions: total,
      percentage,
      isPassed,
      status: pending ? 'pending_review' : 'graded',
      answers: scored.map(({ question_id, selected_option_id, is_correct, answer_text }) => ({
        question_id,
        selected_option_id,
        is_correct,
        answer_text,
      })),
    });

    // Passing can complete the course. Best-effort — never breaks the attempt.
    if (isPassed === 1) await this.onAttemptPassed(scope, userId, courseId);
    // A custom completion rule (0108) may ask for a min_score below the
    // assessment's own pass mark, so a graded non-pass can complete such a
    // course. Default-rule courses are untouched.
    else if (!pending && (await this.certificates.courseHasCompletionRule(courseId))) {
      await this.onAttemptPassed(scope, userId, courseId);
    }

    return {
      result: {
        attempt_id: attemptId,
        score,
        total_questions: total,
        percentage,
        is_passed: isPassed === 1,
        passing_score: passingScore,
        status: pending ? 'pending_review' : 'graded',
        pending_review: pending,
        // The key (correct answers, explanations) only once the learner has
        // passed, this attempt or an earlier one (D9). A fail still says which
        // answers were right or wrong.
        questions_review: withheldUnlessPassed(
          this.reviewOf(key, scored, !pending),
          isPassed === 1 || (await this.repository.hasPassed(scope, userId, assessmentId)),
        ),
      },
    };
  }

  /**
   * THE completion hook for a passed attempt, shared by an auto-graded
   * submit and a free-text grade (0111) so both fire exactly the same side
   * effects. Each step is idempotent and best-effort: `autoIssue` issues
   * nothing when a certificate row already exists or the course is not
   * complete by the one completion rule, and that same guard is what makes
   * the course-completed notification fire once.
   */
  private async onAttemptPassed(scope: OrgScope, userId: number, courseId: number) {
    await this.certificates.autoIssue(scope, userId, courseId);
    // Passing the assessment can be what finishes the course, and the
    // course can be the last step of a journey (spec §4.2).
    await this.journeys.onCourseProgress(scope, userId, courseId);
    // Record any competencies the course imparts (spec ai-insights.md).
    await this.competencies.onCourseCompleted(scope, userId, courseId);
  }

  /* ── Grading free text (0111) ── */

  /** The grading queue: attempts waiting in `pending_review`, oldest first. */
  async listPendingAttempts(
    scope: OrgScope,
    filter: { assessmentId?: number; courseId?: number },
  ) {
    const rows = await this.repository.listPendingAttempts(scope, filter);
    return {
      attempts: rows.map((row) => ({
        id: row.id,
        status: 'pending_review',
        submitted_at: row.submitted_at,
        learner: {
          id: row.user_id,
          name: `${row.first_name} ${row.last_name}`.trim(),
          email: row.email,
        },
        assessment: {
          id: row.assessment_id,
          public_id: row.assessment_public_id,
          title: row.assessment_title,
        },
        course: { id: row.course_id, public_id: row.course_public_id, name: row.course_name },
        // Provisional: the auto-graded part only.
        score: Number(row.score),
        total_questions: Number(row.total_questions),
        percentage: Number(row.percentage),
        answers_to_grade: Number(row.answers_to_grade),
      })),
    };
  }

  /** One attempt for the grader: every question, the learner's answer, the model answer. */
  async getAttemptForGrading(scope: OrgScope, attemptId: number) {
    const attempt = await this.repository.findAttempt(scope, attemptId);
    if (!attempt) throw new NotFoundException('Attempt not found');
    const answers = await this.repository.attemptAnswers(scope, attemptId);
    const pending = attempt.status === 'pending_review';
    return {
      attempt: this.attemptSummary(attempt, true),
      answers: answers.map((row) => ({
        question_id: row.question_id,
        question_text: row.question_text,
        question_type: row.question_type,
        answered: row.answer_id !== null,
        answer_text: row.answer_text,
        selected_option_id: row.selected_option_id,
        is_correct: row.is_correct === null ? null : Number(row.is_correct) === 1,
        feedback: row.feedback,
        model_answer: row.question_type === 'freetext' ? row.model_answer : null,
        max_length: row.question_type === 'freetext' ? row.max_length : null,
        needs_grading: pending && this.isGradable(row),
      })),
    };
  }

  /**
   * Grades a `pending_review` attempt: a verdict (and optional note) for
   * EVERY free-text answer in it, then the attempt's score, pass and status
   * are recomputed from all its answers. A pass fires the same completion
   * side effects as an auto-graded pass, exactly once: the repository's
   * conditional update lets one grade through and refuses a second (409).
   */
  async gradeAttempt(
    scope: OrgScope,
    attemptId: number,
    dto: GradeAttemptDto,
    grader: AuthenticatedUser,
  ) {
    const attempt = await this.repository.findAttempt(scope, attemptId);
    if (!attempt) throw new NotFoundException('Attempt not found');
    if (attempt.status !== 'pending_review') {
      throw new ConflictException('This attempt has already been graded.');
    }

    const answers = await this.repository.attemptAnswers(scope, attemptId);
    const gradable = new Set(
      answers.filter((row) => this.isGradable(row)).map((row) => Number(row.question_id)),
    );
    const seen = new Set<number>();
    for (const grade of dto.answers) {
      if (!gradable.has(grade.question_id)) {
        throw new BadRequestException(
          `Question ${grade.question_id} is not a free-text answer waiting in this attempt.`,
        );
      }
      if (seen.has(grade.question_id)) {
        throw new BadRequestException(`Question ${grade.question_id} is graded twice.`);
      }
      seen.add(grade.question_id);
    }
    const missing = [...gradable].filter((id) => !seen.has(id));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Grade every free-text answer. Missing: question ${missing.join(', ')}.`,
      );
    }

    const outcome = await this.repository.gradeAttempt(scope, attemptId, {
      grades: dto.answers.map((g) => ({
        questionId: g.question_id,
        isCorrect: g.is_correct,
        feedback: g.feedback ?? null,
      })),
      feedback: dto.feedback ?? null,
      gradedBy: grader.userId,
      totalQuestions: Number(attempt.total_questions),
      passingScore: Number(attempt.passing_score),
    });
    if (!outcome) throw new ConflictException('This attempt has already been graded.');

    // The learner's course can complete now. The grader's scope is the
    // learner's organization: findAttempt is org-scoped on the attempt.
    // A non-pass only where a custom rule could still be met (0108), as in
    // submitAttempt.
    if (
      outcome.is_passed === 1 ||
      (await this.certificates.courseHasCompletionRule(Number(attempt.course_id)))
    ) {
      await this.onAttemptPassed(scope, Number(attempt.user_id), Number(attempt.course_id));
    }

    return {
      attempt: {
        ...this.attemptSummary(attempt, true),
        status: 'graded',
        score: outcome.score,
        percentage: outcome.percentage,
        is_passed: outcome.is_passed === 1,
        feedback: dto.feedback ?? null,
        graded_by: grader.userId,
        graded_at: outcome.graded_at,
      },
    };
  }

  /**
   * The learner's own attempt with its per-answer result and the grader's
   * notes. The model answer of a free-text question shows once the attempt
   * is graded, never while it waits.
   */
  async getAttemptReview(
    scope: OrgScope,
    assessmentId: number,
    attemptId: number,
    userId: number,
  ) {
    const attempt = await this.repository.findAttempt(scope, attemptId, userId);
    if (!attempt || Number(attempt.assessment_id) !== assessmentId) {
      throw new NotFoundException('Attempt not found');
    }
    const graded = attempt.status === 'graded';
    // D9: the key only after a pass (this attempt or any other).
    const reveal = await this.repository.hasPassed(scope, userId, assessmentId);
    const answers = await this.repository.attemptAnswers(scope, attemptId);
    return {
      attempt: this.attemptSummary(attempt, false),
      answers: answers.map((row) => {
        const waiting = !graded && this.isGradable(row);
        return {
          question_id: row.question_id,
          question_text: row.question_text,
          question_type: row.question_type,
          answered: row.answer_id !== null,
          answer_text: row.answer_text,
          selected_option_id: row.selected_option_id,
          is_pending: waiting,
          is_correct: waiting || row.is_correct === null ? null : Number(row.is_correct) === 1,
          feedback: row.feedback,
          // Revealed after submit, like the other types' keys; the model
          // answer only once a person has graded the attempt.
          correct_answer:
            !reveal || isOptionBacked(row.question_type) || row.question_type === 'freetext'
              ? null
              : row.correct_answer,
          model_answer:
            reveal && graded && row.question_type === 'freetext' ? row.model_answer : null,
          explanation: reveal ? row.explanation : null,
        };
      }),
    };
  }

  /** A free-text answer the learner actually wrote something in. */
  private isGradable(row: { question_type: string; answer_id: number | null; answer_text: string | null }) {
    return row.question_type === 'freetext' && row.answer_id !== null && !!row.answer_text;
  }

  private attemptSummary(
    attempt: NonNullable<Awaited<ReturnType<AssessmentsRepository['findAttempt']>>>,
    withLearner: boolean,
  ) {
    return {
      id: attempt.id,
      assessment_id: attempt.assessment_id,
      assessment_title: attempt.assessment_title,
      course_id: attempt.course_id,
      course_name: attempt.course_name,
      status: attempt.status,
      score: Number(attempt.score),
      total_questions: Number(attempt.total_questions),
      percentage: Number(attempt.percentage),
      is_passed: Number(attempt.is_passed) === 1,
      passing_score: Number(attempt.passing_score),
      feedback: attempt.feedback,
      submitted_at: attempt.submitted_at,
      graded_at: attempt.graded_at,
      ...(withLearner
        ? {
            graded_by: attempt.graded_by,
            learner: {
              id: attempt.user_id,
              name: `${attempt.first_name} ${attempt.last_name}`.trim(),
              email: attempt.email,
            },
          }
        : {}),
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
        // Ordering (0111): the learner's sequence, foreign ids dropped and a
        // repeated id kept at its first place. A short or padded sequence
        // simply fails the all-or-nothing comparison.
        const orderedIds = [
          ...new Set((answer.ordered_option_ids ?? []).filter((id) => own.has(Number(id)))),
        ];
        const type = question.question_type;
        // Free text (0111): kept as typed (trimmed), checked against the
        // question's own cap, and left for a grader. A blank one is simply
        // unanswered: wrong, with nothing to review.
        const text = type === 'freetext' && typeof answer.answer === 'string' ? answer.answer.trim() : '';
        const cap = Number(question.max_length ?? FREE_TEXT_DEFAULT_MAX_LENGTH);
        if (text.length > cap) {
          throw new BadRequestException(
            `The answer to question ${answer.question_id} is longer than ${cap} characters.`,
          );
        }
        const isCorrect = isAnswerCorrect(
          {
            question_type: type,
            correct_answer: question.correct_answer,
            correct_option_ids: question.correct_option_ids ?? [],
            ordered_option_ids: question.ordered_option_ids ?? [],
          },
          {
            selected_option_ids: selectedIds,
            answer: answer.answer ?? null,
            pairs: answer.pairs ?? null,
            ordered_option_ids: orderedIds,
          },
        )
          ? 1
          : 0;
        if (isCorrect) score++;
        return {
          question_id: answer.question_id,
          // The answer row holds one option. A multi-select keeps its first
          // choice there, an ordering its first item; correctness is in
          // is_correct either way.
          selected_option_id: (type === 'ordering' ? orderedIds[0] : selectedIds[0]) ?? null,
          selected_option_ids: selectedIds,
          ordered_option_ids: orderedIds,
          is_correct: isCorrect,
          is_pending: text.length > 0,
          answer_text:
            type === 'freetext'
              ? text || null
              : type === 'ordering' && orderedIds.length > 0
                ? JSON.stringify(orderedIds)
                : null,
        };
      });

    return { scored, score, pending: scored.some((a) => a.is_pending) };
  }

  /** The per-question review shown after an attempt, real or preview. */
  private reviewOf(
    key: Awaited<ReturnType<AssessmentsRepository['answerKey']>>,
    scored: ReturnType<AssessmentsService['gradeAnswers']>['scored'],
    /** False while a grader has the attempt: the model answer waits too. */
    graded: boolean,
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
        correct_answer:
          isOptionBacked(question.question_type) || question.question_type === 'freetext'
            ? null
            : question.correct_answer,
        // Ordering (0111): the right sequence and the one given.
        correct_order: question.question_type === 'ordering' ? (question.ordered_option_ids ?? []) : [],
        selected_order: answer?.ordered_option_ids ?? [],
        // Free text (0111): the grader's reference, only once graded.
        model_answer:
          graded && question.question_type === 'freetext' ? (question.model_answer ?? null) : null,
        // Revealed with the result, like the correct answer.
        explanation: question.explanation ?? null,
        is_pending: answer?.is_pending === true,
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
    const { scored, score, pending } = this.gradeAnswers(key, dto.answers);
    const total = key.length;
    const percentage = total > 0 ? Math.round((score / total) * 100) : 0;
    const passingScore = Number(assessment.passing_score);
    return {
      result: {
        attempt_id: null,
        score,
        total_questions: total,
        percentage,
        // As a learner's: a free-text answer would wait for a grader.
        is_passed: !pending && percentage >= passingScore,
        passing_score: passingScore,
        status: pending ? 'pending_review' : 'graded',
        pending_review: pending,
        questions_review: this.reviewOf(key, scored, !pending),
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
    // `model_answer` (free text, 0111) is the grader's, never the learner's.
    const {
      explanation: _withheld,
      model_answer: _grader,
      ...rest
    } = question as T & { explanation?: unknown; model_answer?: unknown };
    return {
      ...rest,
      correct_answer: null,
      // Ordering (0111): the items in a neutral order (alphabetical), never
      // the stored one, which is usually the order the author typed them in,
      // i.e. the answer. correct_position is never selected for a learner.
      ...(question.question_type === 'ordering'
        ? {
            options: [...((rest as { options?: { option_text?: unknown; id?: unknown }[] }).options ?? [])].sort(
              (a, b) =>
                String(a.option_text).localeCompare(String(b.option_text)) ||
                Number(a.id) - Number(b.id),
            ),
          }
        : {}),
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
      modelAnswer?: string | null;
      maxLength?: number | null;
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
      // Free text (0111). Stripped again for a learner by forLearner.
      model_answer: question.modelAnswer ?? null,
      max_length: question.maxLength ?? null,
      options: this.orderOptions(question.questionType, byQuestion.get(Number(question.id)) ?? []),
    }));
  }

  /**
   * An ordering question's options in their right sequence when the rows
   * carry `correct_position` (the admin read). The learner's rows do not, so
   * they keep the order the query gave and forLearner re-sorts them.
   */
  private orderOptions(type: string | undefined, options: unknown[]) {
    if (type !== 'ordering') return options;
    const rows = options as { correct_position?: number | null; id?: number }[];
    if (!rows.some((o) => o.correct_position != null)) return options;
    return [...rows].sort(
      (a, b) =>
        Number(a.correct_position ?? 0) - Number(b.correct_position ?? 0) ||
        Number(a.id) - Number(b.id),
    );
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

  private assertQuestionShape(dto: QuestionDto): { type: string; options: OptionInput[] } {
    const type = dto.question_type || 'mcq';

    // Free text (0111): nothing to check. The model answer is optional and
    // the cap is bounded by the DTO.
    if (type === 'freetext') return { type, options: [] };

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
      return { type, options: [] };
    }

    const options = dto.options ?? [];
    if (options.length < 2) {
      throw new BadRequestException('At least 2 options required');
    }

    // Ordering (0111): no option is "correct", each has a place instead.
    if (type === 'ordering') {
      const positions = resolveOrderingPositions(options);
      if (typeof positions === 'string') throw new BadRequestException(positions);
      return {
        type,
        options: options.map((option, i) => ({
          option_text: option.option_text,
          is_correct: false,
          correct_position: positions[i],
        })),
      };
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
    return {
      type,
      options: options.map((option) => ({
        option_text: option.option_text,
        is_correct: !!option.is_correct,
        correct_position: null,
      })),
    };
  }

  /**
   * `correct_answer` holds the key for fill-in-the-blank and matching only.
   * The options-backed types keep theirs on the options, and free text has
   * no key (its `model_answer` is a separate, grader-only column).
   */
  private storedCorrectAnswer(type: string, dto: QuestionDto): string | null {
    if (isOptionBacked(type) || type === 'freetext') return null;
    return dto.correct_answer ?? null;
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

/**
 * A per-question review with the answer key removed unless `reveal` (D9 of the
 * AI tutor plan, owner 2026-12-12). Keeps what the learner chose and whether
 * each answer was right, so a failed attempt still shows where to revise;
 * drops the correct options, expected answers, correct order, the grader's
 * model answer and the explanation.
 */
export function withheldUnlessPassed<
  T extends {
    correct_option_id?: unknown;
    correct_option_ids?: unknown[];
    correct_answer?: unknown;
    correct_order?: unknown[];
    model_answer?: unknown;
    explanation?: unknown;
  },
>(review: T[], reveal: boolean): T[] {
  if (reveal) return review;
  return review.map((q) => ({
    ...q,
    correct_option_id: null,
    correct_option_ids: [],
    correct_answer: null,
    correct_order: [],
    model_answer: null,
    explanation: null,
  }));
}
