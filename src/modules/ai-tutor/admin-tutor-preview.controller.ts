import { Body, Controller, HttpCode, Post } from '@nestjs/common';

import { CrossPortal, CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import { CONTENT_READERS } from '@/common/cross-portal';
import { RateLimit } from '@/common/rate-limit/rate-limit';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { PreviewTutorDto } from './tutor.dto';
import { TutorService } from './tutor.service';

/**
 * "Try the tutor" in the admin course preview (v2 docs/ai-tutor/05 phase 1):
 * the people who read course content can ask the tutor what a learner would
 * ask, and see what it answers and cites. Nothing is stored.
 */
@Controller('admin/ai/tutor')
@Roles('admin')
export class AdminTutorPreviewController {
  constructor(private readonly tutor: TutorService) {}

  @Post('preview')
  @HttpCode(200)
  @CrossPortal(...CONTENT_READERS)
  @RateLimit({
    name: 'ai-tutor-preview',
    by: 'user',
    limit: 10,
    windowSeconds: 60,
    message: "You're asking very quickly. Wait a moment and try again.",
  })
  preview(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: PreviewTutorDto,
  ) {
    return this.tutor.preview(scope, user.userId, {
      lessonId: dto.lesson_id,
      activeLocator: dto.active_locator ?? null,
      selectedText: dto.selected_text ?? null,
      pageContext: dto.page_context ?? 'learning',
      message: dto.user_message,
      history: dto.history ?? null,
    });
  }
}
