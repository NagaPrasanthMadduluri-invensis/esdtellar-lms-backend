import { Body, Controller, Param, Post } from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';

import { DueDateExtensionsService } from './due-date-extensions.service';
import { RequestExtensionDto } from './dto/due-date-extension.dto';

/**
 * A learner asks for more time on their own locked course. No user id in the
 * route: who is asking comes from the token. No `@Permissions()`: any learner
 * may ask about a course assigned to them.
 */
@Controller('learner/courses')
@Roles('learner')
export class LearnerDueDateExtensionsController {
  constructor(
    private readonly extensions: DueDateExtensionsService,
    private readonly publicId: PublicIdService,
  ) {}

  @Post(':courseId/extension-request')
  async request(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('courseId') courseIdParam: string,
    @Body() dto: RequestExtensionDto,
  ) {
    const courseId = await this.publicId.resolveId('courses', courseIdParam);
    if (courseId === null) {
      // Same answer as "not assigned to you", so nothing about other tenants leaks.
      return this.extensions.request(scope, user, -1, dto.reason);
    }
    return this.extensions.request(scope, user, courseId, dto.reason);
  }
}
