import { Controller, Get, Param } from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { ProgressSharesService } from './progress-shares.service';

/**
 * The read-only view of a learner's shared progress (0100).
 *
 * Two audiences on one route, deliberately: the manager rides in the
 * learner portal and an admin in the admin portal, and both open the same
 * link. `@Roles('learner', 'admin')` only says which portals may ask; WHO
 * may see it — the learner's current manager, or an admin holding
 * `view_employees` — is decided by the service on every request, because
 * it depends on the share and on the reporting line now, which no
 * decorator can know.
 */
@Controller('learner/progress/shares')
@Roles('learner', 'admin')
export class ProgressShareViewController {
  constructor(private readonly shares: ProgressSharesService) {}

  @Get(':id/view')
  async view(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.shares.view(scope, user, id);
  }
}
