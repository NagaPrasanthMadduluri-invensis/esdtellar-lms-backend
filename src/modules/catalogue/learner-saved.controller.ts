import { Controller, Delete, Get, HttpCode, HttpStatus, Param, Put } from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';

import { CatalogueService } from './catalogue.service';

/**
 * Saved for later (0129): catalogue courses the learner keeps without
 * enrolling. `:courseId` is the numeric id or the public UUID. The caller's
 * own list only.
 */
@Controller('learner/saved')
@Roles('learner')
export class LearnerSavedController {
  constructor(
    private readonly catalogue: CatalogueService,
    private readonly publicId: PublicIdService,
  ) {}

  @Get()
  async list(@CurrentScope() scope: OrgScope, @CurrentUser() user: AuthenticatedUser) {
    return this.catalogue.savedList(scope, user.userId);
  }

  @Put(':courseId')
  async save(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('courseId') courseIdParam: string,
  ) {
    const courseId = await this.publicId.resolveIdOrThrow('courses', courseIdParam);
    return this.catalogue.save(scope, user.userId, courseId);
  }

  @Delete(':courseId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unsave(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('courseId') courseIdParam: string,
  ): Promise<void> {
    const courseId = await this.publicId.resolveIdOrThrow('courses', courseIdParam);
    await this.catalogue.unsave(scope, user.userId, courseId);
  }
}
