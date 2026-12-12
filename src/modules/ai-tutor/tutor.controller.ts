import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import { RateLimit } from '@/common/rate-limit/rate-limit';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { AskTutorDto } from './tutor.dto';
import { TutorService } from './tutor.service';

/**
 * The learner's lesson tutor (v2 docs/ai-tutor/03). Identity and org come
 * only from the token; every route re-proves lesson access through
 * `LearnerService.lessonAccess` before reading anything. A support session
 * (impersonation) never uses the tutor.
 */
@Controller('learner/ai/tutor')
@Roles('learner')
export class TutorController {
  constructor(private readonly tutor: TutorService) {}

  @Get('lessons/:lessonId/status')
  status(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('lessonId') lessonId: string,
  ) {
    return this.tutor.status(scope, user.userId, lessonId, !!user.impersonatorId);
  }

  @Post('messages')
  @HttpCode(200)
  @RateLimit({
    name: 'ai-tutor-burst',
    by: 'user',
    limit: 10,
    windowSeconds: 60,
    message: "You're asking very quickly. Wait a moment and try again.",
  })
  ask(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AskTutorDto,
  ) {
    return this.tutor.ask(
      scope,
      user.userId,
      {
        lessonId: dto.lesson_id,
        courseId: dto.course_id,
        activeLocator: dto.active_locator ?? null,
        selectedText: dto.selected_text ?? null,
        pageContext: dto.page_context,
        assessmentId: dto.assessment_id ?? null,
        conversationId: dto.conversation_id ?? null,
        message: dto.user_message,
      },
      !!user.impersonatorId,
    );
  }

  @Get('conversations/:conversationId')
  conversation(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('conversationId') id: string,
  ) {
    return this.tutor.conversation(scope, user.userId, id);
  }

  @Delete('conversations/:conversationId')
  remove(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('conversationId') id: string,
  ) {
    return this.tutor.deleteConversation(scope, user.userId, id);
  }
}
