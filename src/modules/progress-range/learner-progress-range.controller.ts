import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
} from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import { RateLimit } from '@/common/rate-limit/rate-limit';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { CreateShareDto } from './dto/create-share.dto';
import { RangeQueryDto } from './dto/range-query.dto';
import { ProgressRangeService } from './progress-range.service';
import { ProgressSharesService } from './progress-shares.service';

/**
 * My progress by date range, and sharing it with a manager (0100) — the
 * learner's own side.
 *
 * NO ROUTE TAKES A USER ID: whose progress it is comes from the token, so a
 * learner can neither read nor share a colleague's. No `@Permissions()`:
 * every learner may see and share their own progress. A manager rides in
 * the learner portal and reaches this for their own progress, like anyone.
 */
@Controller('learner/progress')
@Roles('learner')
export class LearnerProgressRangeController {
  constructor(
    private readonly progress: ProgressRangeService,
    private readonly shares: ProgressSharesService,
  ) {}

  /** Every section for one range. `view=manager` is exactly what the manager would see. */
  @Get('range')
  async range(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: RangeQueryDto,
  ) {
    return this.progress.forLearner(scope, user.userId, query);
  }

  /** The current reporting-line manager, and the learner's live share if any. */
  @Get('shares/current')
  async current(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.shares.current(scope, user);
  }

  /** Share a range with the current manager for 30 days; replaces a live share. */
  // Each share emails a manager; nobody needs more than a few an hour.
  @RateLimit({ name: 'progress-share', by: 'user', limit: 10, windowSeconds: 3600,
    message: 'You have shared your progress several times recently.' })
  @Post('shares')
  async create(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateShareDto,
  ) {
    return this.shares.create(scope, user, dto.from, dto.to);
  }

  /** Stop sharing, at once. */
  @Delete('shares/:id')
  async stop(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.shares.stop(scope, user, id);
  }
}
