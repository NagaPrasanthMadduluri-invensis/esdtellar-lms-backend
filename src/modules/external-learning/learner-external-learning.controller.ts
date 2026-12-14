import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
} from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import { RateLimit } from '@/common/rate-limit/rate-limit';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { CreateExternalLearningDto, UpdateExternalLearningDto } from './external-learning.dto';
import { ExternalLearningService } from './external-learning.service';

/** Learning done elsewhere (0130): the caller's own items only. */
@Controller('learner/external-learning')
@Roles('learner')
export class LearnerExternalLearningController {
  constructor(private readonly external: ExternalLearningService) {}

  @Get()
  async list(@CurrentScope() scope: OrgScope, @CurrentUser() user: AuthenticatedUser) {
    return this.external.list(scope, user.userId);
  }

  @Post()
  @RateLimit({ name: 'external-learning', by: 'user', limit: 60, windowSeconds: 3600,
    message: 'You have logged a lot of learning in a short time. Wait a moment and try again.' })
  async create(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateExternalLearningDto,
  ) {
    return this.external.create(scope, user.userId, dto);
  }

  @Patch(':id')
  async update(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateExternalLearningDto,
  ) {
    return this.external.update(scope, user.userId, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ): Promise<void> {
    await this.external.remove(scope, user.userId, id);
  }
}
