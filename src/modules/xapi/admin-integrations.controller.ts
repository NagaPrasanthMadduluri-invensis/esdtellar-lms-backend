import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query } from '@nestjs/common';

import { CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { CreateXapiConnectionDto, ListXapiStatementsQueryDto, MatchXapiStatementDto } from './dto/xapi.dto';
import { XapiService } from './xapi.service';

/**
 * The admin side of xAPI receive (0090). Every route needs
 * `manage_integrations`: a connection is a credential that can WRITE
 * completions into the organisation, so holding one is a deliberate grant.
 */
@Controller('admin/integrations')
@Roles('admin')
@Permissions('manage_integrations')
export class AdminIntegrationsController {
  constructor(private readonly xapi: XapiService) {}

  @Get('connections')
  list(@CurrentScope() scope: OrgScope) {
    return this.xapi.listConnections(scope);
  }

  /** The secret is in this response ONCE. */
  @Post('connections')
  create(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: CreateXapiConnectionDto,
  ) {
    return this.xapi.createConnection(scope, admin, dto);
  }

  @Post('connections/:id/revoke')
  @HttpCode(HttpStatus.OK)
  revoke(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.xapi.revokeConnection(scope, admin, id);
  }

  @Get('statements')
  statements(@CurrentScope() scope: OrgScope, @Query() q: ListXapiStatementsQueryDto) {
    return this.xapi.listStatements(scope, q);
  }

  /** One statement, with its raw JSON fetched from R2 (or its pending copy). */
  @Get('statements/:id')
  statement(@CurrentScope() scope: OrgScope, @Param('id', ParseIntPipe) id: number) {
    return this.xapi.getStatement(scope, id);
  }

  @Post('statements/:id/match')
  @HttpCode(HttpStatus.OK)
  match(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: MatchXapiStatementDto,
  ) {
    return this.xapi.matchStatement(scope, admin, id, dto.user_id);
  }

  @Post('statements/:id/discard')
  @HttpCode(HttpStatus.OK)
  discard(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.xapi.discardStatement(scope, admin, id);
  }
}
