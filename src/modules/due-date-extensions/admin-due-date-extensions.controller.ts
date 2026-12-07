import { Body, Controller, Get, Param, ParseIntPipe, Patch, Query } from '@nestjs/common';

import { CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { DueDateExtensionsService } from './due-date-extensions.service';
import { DecideExtensionDto, ListExtensionRequestsQueryDto } from './dto/due-date-extension.dto';

/** The Admin's queue of "more time" requests: the people who assign learning answer them. */
@Controller('admin/extension-requests')
@Roles('admin')
@Permissions('assign_learning')
export class AdminDueDateExtensionsController {
  constructor(private readonly extensions: DueDateExtensionsService) {}

  @Get()
  async list(@CurrentScope() scope: OrgScope, @Query() query: ListExtensionRequestsQueryDto) {
    return this.extensions.list(scope, query);
  }

  @Patch(':id')
  async decide(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DecideExtensionDto,
  ) {
    return this.extensions.decide(scope, user, id, dto);
  }
}
