import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';

import { CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { CreatePointAdjustmentDto } from './dto/create-point-adjustment.dto';
import { ListPointAdjustmentsQueryDto } from './dto/list-point-adjustments-query.dto';
import { UpdateScoringRulesDto } from './dto/update-scoring-rules.dto';
import { ScoringService } from './scoring.service';

/**
 * Scoring rules and manual point adjustments (0095). Every route needs
 * `manage_scoring`: these decide what learners are paid and let an admin
 * change a named learner's total. Learners only read the live values through
 * `GET /learner/leaderboard`.
 */
@Controller('admin/scoring')
@Roles('admin')
@Permissions('manage_scoring')
export class AdminScoringController {
  constructor(private readonly scoring: ScoringService) {}

  @Get('rules')
  rules(@CurrentScope() scope: OrgScope) {
    return this.scoring.getRules(scope);
  }

  @Put('rules')
  save(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: UpdateScoringRulesDto,
  ) {
    return this.scoring.saveRules(scope, admin, dto);
  }

  @Post('reset')
  reset(@CurrentScope() scope: OrgScope, @CurrentUser() admin: AuthenticatedUser) {
    return this.scoring.resetRules(scope, admin);
  }

  @Post('lock')
  lock(@CurrentScope() scope: OrgScope, @CurrentUser() admin: AuthenticatedUser) {
    return this.scoring.lock(scope, admin);
  }

  @Post('unlock')
  unlock(@CurrentScope() scope: OrgScope, @CurrentUser() admin: AuthenticatedUser) {
    return this.scoring.unlock(scope, admin);
  }

  @Post('adjustments')
  adjust(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: CreatePointAdjustmentDto,
  ) {
    return this.scoring.adjust(scope, admin, dto);
  }

  @Get('adjustments')
  adjustments(@CurrentScope() scope: OrgScope, @Query() query: ListPointAdjustmentsQueryDto) {
    return this.scoring.listAdjustments(scope, query);
  }

  @Post('adjustments/:id/undo')
  undo(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.scoring.undo(scope, admin, id);
  }
}
