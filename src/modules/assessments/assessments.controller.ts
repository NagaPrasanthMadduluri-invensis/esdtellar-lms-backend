import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';

import { CrossPortal, CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import { CONTENT_READERS } from '@/common/cross-portal';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';

import { AssessmentsService } from './assessments.service';
import {
  AssessmentDto,
  GradeAttemptDto,
  PendingAttemptsQueryDto,
  QuestionDto,
  SubmitAttemptDto,
} from './dto/assessment.dto';

/** `/api/admin/all-assessments` — flat list across every course. */
@Controller('admin/all-assessments')
@Roles('admin')
export class AllAssessmentsController {
  constructor(private readonly assessments: AssessmentsService) {}

  @Get()
  @CrossPortal(...CONTENT_READERS)
  async list(@CurrentScope() scope: OrgScope) {
    return this.assessments.listAll(scope);
  }
}

@Controller('admin/courses/:courseId/assessments')
@Roles('admin')
export class CourseAssessmentsController {
  constructor(
    private readonly assessments: AssessmentsService,
    // :courseId is the course's public UUID (0046); resolve inline with a
    // STRING param (a number-typed param is coerced to NaN by the global
    // ValidationPipe before any param pipe runs).
    private readonly publicId: PublicIdService,
  ) {}

  @Get()
  @CrossPortal(...CONTENT_READERS)
  async list(
    @Param('courseId') courseIdParam: string,
    @CurrentScope() scope: OrgScope,
  ) {
    const courseId = await this.publicId.resolveIdOrThrow('courses', courseIdParam);
    return this.assessments.listByCourse(scope, courseId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Permissions('build_assessments')
  async create(
    @Param('courseId') courseIdParam: string,
    @Body() dto: AssessmentDto,
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
  ) {
    const courseId = await this.publicId.resolveIdOrThrow('courses', courseIdParam);
    return this.assessments.create(scope, courseId, dto, admin);
  }
}

@Controller('admin/assessments')
@Roles('admin')
export class AdminAssessmentsController {
  constructor(
    private readonly assessments: AssessmentsService,
    private readonly publicId: PublicIdService,
  ) {}

  /** Course preview (§10.64): the learner's view, no answer key. */
  @Get(':assessmentId/preview')
  @CrossPortal(...CONTENT_READERS)
  async preview(
    @Param('assessmentId') assessmentIdParam: string,
    @CurrentScope() scope: OrgScope,
  ) {
    const assessmentId = await this.publicId.resolveIdOrThrow('assessments', assessmentIdParam);
    return this.assessments.previewForAdmin(scope, assessmentId);
  }

  /** Course preview (§10.64): graded like a real attempt, recorded nowhere. */
  @Post(':assessmentId/preview-attempt')
  @CrossPortal(...CONTENT_READERS)
  @HttpCode(HttpStatus.OK)
  async previewAttempt(
    @Param('assessmentId') assessmentIdParam: string,
    @Body() dto: SubmitAttemptDto,
    @CurrentScope() scope: OrgScope,
  ) {
    const assessmentId = await this.publicId.resolveIdOrThrow('assessments', assessmentIdParam);
    return this.assessments.previewAttempt(scope, assessmentId, dto);
  }

  @Get(':assessmentId')
  @CrossPortal(...CONTENT_READERS)
  async get(
    @Param('assessmentId', ParseIntPipe) assessmentId: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.getForAdmin(scope, assessmentId);
  }

  @Put(':assessmentId')
  @Permissions('build_assessments')
  async update(
    @Param('assessmentId', ParseIntPipe) assessmentId: number,
    @Body() dto: AssessmentDto,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.update(scope, assessmentId, dto);
  }

  /**
   * Attach to / detach from the course. Symmetric with the SCORM assign routes:
   * the verb is the method, so the two states are greppable rather than hidden
   * behind a boolean in an update payload.
   */
  @Post(':assessmentId/attach')
  @HttpCode(HttpStatus.OK)
  @Permissions('manage_assessments')
  async attach(
    @Param('assessmentId', ParseIntPipe) assessmentId: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.setAttached(scope, assessmentId, true);
  }

  @Delete(':assessmentId/attach')
  @Permissions('manage_assessments')
  async detach(
    @Param('assessmentId', ParseIntPipe) assessmentId: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.setAttached(scope, assessmentId, false);
  }

  @Delete(':assessmentId')
  @Permissions('build_assessments')
  async remove(
    @Param('assessmentId', ParseIntPipe) assessmentId: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.remove(scope, assessmentId);
  }

  @Post(':assessmentId/questions')
  @HttpCode(HttpStatus.CREATED)
  @Permissions('build_assessments')
  async addQuestion(
    @Param('assessmentId', ParseIntPipe) assessmentId: number,
    @Body() dto: QuestionDto,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.addQuestion(scope, assessmentId, dto);
  }
}

@Controller('admin/questions')
@Roles('admin')
export class QuestionsController {
  constructor(private readonly assessments: AssessmentsService) {}

  @Put(':questionId')
  @Permissions('build_assessments')
  async update(
    @Param('questionId', ParseIntPipe) questionId: number,
    @Body() dto: QuestionDto,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.updateQuestion(scope, questionId, dto);
  }

  @Delete(':questionId')
  @Permissions('build_assessments')
  async remove(
    @Param('questionId', ParseIntPipe) questionId: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.removeQuestion(scope, questionId);
  }
}

/**
 * Grading free-text answers (0111): the queue of attempts waiting in
 * `pending_review`, one attempt with its answers, and the grade. Every route
 * names `grade_assessments`, so a Trainer (or any) role given it as an extra
 * reaches them too (§10.65).
 */
@Controller('admin/assessment-attempts')
@Roles('admin')
export class AssessmentGradingController {
  constructor(
    private readonly assessments: AssessmentsService,
    private readonly publicId: PublicIdService,
  ) {}

  @Get('pending')
  @Permissions('grade_assessments')
  async pending(@Query() query: PendingAttemptsQueryDto, @CurrentScope() scope: OrgScope) {
    return this.assessments.listPendingAttempts(scope, {
      assessmentId: query.assessment_id
        ? await this.publicId.resolveIdOrThrow('assessments', query.assessment_id)
        : undefined,
      courseId: query.course_id
        ? await this.publicId.resolveIdOrThrow('courses', query.course_id)
        : undefined,
    });
  }

  @Get(':attemptId')
  @Permissions('grade_assessments')
  async get(
    @Param('attemptId', ParseIntPipe) attemptId: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.getAttemptForGrading(scope, attemptId);
  }

  @Post(':attemptId/grade')
  @HttpCode(HttpStatus.OK)
  @Permissions('grade_assessments')
  async grade(
    @Param('attemptId', ParseIntPipe) attemptId: number,
    @Body() dto: GradeAttemptDto,
    @CurrentScope() scope: OrgScope,
    @CurrentUser() grader: AuthenticatedUser,
  ) {
    return this.assessments.gradeAttempt(scope, attemptId, dto, grader);
  }
}

@Controller('learner/assessments')
@Roles('learner')
export class LearnerAssessmentsController {
  constructor(
    private readonly assessments: AssessmentsService,
    // :assessmentId is now the public UUID (0046); resolve to the integer id,
    // still accepting a bare integer during the transition.
    private readonly publicId: PublicIdService,
  ) {}

  @Get()
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.assessments.listForLearner(scope, user.userId);
  }

  @Get(':assessmentId')
  async get(
    @Param('assessmentId') assessmentIdParam: string,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    const assessmentId = await this.publicId.resolveIdOrThrow('assessments', assessmentIdParam);
    return this.assessments.getForLearner(scope, assessmentId, user.userId);
  }

  @Get(':assessmentId/attempts')
  async attempts(
    @Param('assessmentId') assessmentIdParam: string,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    const assessmentId = await this.publicId.resolveIdOrThrow('assessments', assessmentIdParam);
    return this.assessments.listAttempts(scope, assessmentId, user.userId);
  }

  /** One own attempt with per-answer results and the grader's notes (0111). */
  @Get(':assessmentId/attempts/:attemptId')
  async attempt(
    @Param('assessmentId') assessmentIdParam: string,
    @Param('attemptId', ParseIntPipe) attemptId: number,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    const assessmentId = await this.publicId.resolveIdOrThrow('assessments', assessmentIdParam);
    return this.assessments.getAttemptReview(scope, assessmentId, attemptId, user.userId);
  }

  @Post(':assessmentId/attempt')
  @HttpCode(HttpStatus.OK)
  async submit(
    @Param('assessmentId') assessmentIdParam: string,
    @Body() dto: SubmitAttemptDto,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    const assessmentId = await this.publicId.resolveIdOrThrow('assessments', assessmentIdParam);
    return this.assessments.submitAttempt(scope, assessmentId, user.userId, dto);
  }
}
