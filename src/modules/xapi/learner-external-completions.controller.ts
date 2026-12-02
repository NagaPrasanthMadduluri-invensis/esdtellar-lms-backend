import { Controller, Get } from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { XapiService } from './xapi.service';

/** The learner's own External completions (My Courses, its own tab). No user id in the route. */
@Controller('learner/external-completions')
@Roles('learner')
export class LearnerExternalCompletionsController {
  constructor(private readonly xapi: XapiService) {}

  @Get()
  mine(@CurrentScope() scope: OrgScope, @CurrentUser() user: AuthenticatedUser) {
    return this.xapi.listForLearner(scope, user.userId);
  }
}
