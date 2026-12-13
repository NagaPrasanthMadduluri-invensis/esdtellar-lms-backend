import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';

import { CrossPortal, CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import { RateLimit } from '@/common/rate-limit/rate-limit';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { AskAssistantDto } from './assistant.dto';
import { AssistantService } from './assistant.service';

/**
 * Who may open the assistant from outside the admin portal: anyone whose role
 * holds a permission one of its tools needs. Inside, each tool re-checks its
 * own permission (A2), so a role sees only what its pages show.
 */
const ASSISTANT_READERS = ['view_dashboard', 'view_reports', 'manage_courses', 'upload_content'] as const;

/**
 * The admin AI learning assistant (v2 docs/ai-tutor/06 §6). Identity, org and
 * permissions come only from the token; conversations are the caller's own.
 * The question text is redacted from the audit log (audit.middleware).
 */
@Controller('admin/ai/assistant')
@Roles('admin')
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Post('messages')
  @HttpCode(200)
  @CrossPortal(...ASSISTANT_READERS)
  @RateLimit({
    name: 'ai-assistant-burst',
    by: 'user',
    limit: 10,
    windowSeconds: 60,
    message: "You're asking very quickly. Wait a moment and try again.",
  })
  ask(@CurrentScope() scope: OrgScope, @CurrentUser() user: AuthenticatedUser, @Body() dto: AskAssistantDto) {
    return this.assistant.ask(scope, user, {
      conversationId: dto.conversation_id ?? null,
      message: dto.message,
      context: dto.context ? { courseId: dto.context.course_id ?? null, report: dto.context.report ?? null } : null,
    });
  }

  /** The admin's own previous chats, newest first (History). */
  @Get('conversations')
  @CrossPortal(...ASSISTANT_READERS)
  conversations(@CurrentScope() scope: OrgScope, @CurrentUser() user: AuthenticatedUser) {
    return this.assistant.conversations(scope, user.userId);
  }

  @Get('conversations/:conversationId')
  @CrossPortal(...ASSISTANT_READERS)
  conversation(@CurrentScope() scope: OrgScope, @CurrentUser() user: AuthenticatedUser, @Param('conversationId') id: string) {
    return this.assistant.conversation(scope, user.userId, id);
  }

  @Delete('conversations/:conversationId')
  @CrossPortal(...ASSISTANT_READERS)
  remove(@CurrentScope() scope: OrgScope, @CurrentUser() user: AuthenticatedUser, @Param('conversationId') id: string) {
    return this.assistant.deleteConversation(scope, user.userId, id);
  }
}
