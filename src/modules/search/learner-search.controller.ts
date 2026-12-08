import { Controller, Get, Query } from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { LearnerSearchQueryDto } from './dto/search-query.dto';
import { SearchService } from './search.service';

/** Home's search: everything the learner can already open, by name. */
@Controller('learner/search')
@Roles('learner')
export class LearnerSearchController {
  constructor(private readonly search: SearchService) {}

  @Get()
  async find(
    @Query() query: LearnerSearchQueryDto,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.search.search(scope, user.userId, query.q);
  }
}
