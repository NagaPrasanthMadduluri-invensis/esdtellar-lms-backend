import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Post, Put } from '@nestjs/common';

import { CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { ConnectHrDto, PreviewHrImportDto, RunHrImportDto, SaveHrMatchesDto, UploadHrFileDto } from './dto/hr-integrations.dto';
import { HrIntegrationsService } from './hr-integrations.service';

/**
 * Workspace -> Integrations -> HR system (0120). The organization's own admin
 * with manage_integrations (owner, 2026-12-11), always in their own
 * organization (the scope), never another's.
 */
@Controller('admin/integrations/hr')
@Roles('admin')
@Permissions('manage_integrations')
export class HrIntegrationsController {
  constructor(private readonly hr: HrIntegrationsService) {}

  /** The providers offered, and this organization's connection if any. */
  @Get()
  overview(@CurrentScope() scope: OrgScope) {
    return this.hr.overview(scope);
  }

  /** Connect (or update the details). The HR system must accept the key; then employees are read. */
  @Put()
  async connect(@CurrentScope() scope: OrgScope, @CurrentUser() admin: AuthenticatedUser, @Body() dto: ConnectHrDto) {
    await this.hr.connect(scope, admin, dto);
    return this.hr.startFetch(scope);
  }

  @Delete()
  disconnect(@CurrentScope() scope: OrgScope, @CurrentUser() admin: AuthenticatedUser) {
    return this.hr.disconnect(scope, admin);
  }

  /** Read the employees again (in the background; GET shows progress). */
  /** Connect by file: an export from the HR system (JSON or CSV), read like an API read. */
  @Post('upload')
  @HttpCode(HttpStatus.ACCEPTED)
  upload(@CurrentScope() scope: OrgScope, @CurrentUser() actor: AuthenticatedUser, @Body() dto: UploadHrFileDto) {
    return this.hr.upload(scope, actor, dto);
  }

  @Post('fetch')
  @HttpCode(HttpStatus.ACCEPTED)
  fetch(@CurrentScope() scope: OrgScope) {
    return this.hr.startFetch(scope);
  }

  @Get('matching')
  matching(@CurrentScope() scope: OrgScope) {
    return this.hr.matching(scope);
  }

  /** AI suggestions for unmatched fields and values; saves nothing. */
  @Post('matching/suggest')
  @HttpCode(200)
  suggest(@CurrentScope() scope: OrgScope) {
    return this.hr.suggest(scope);
  }

  @Put('matching')
  saveMatching(@CurrentScope() scope: OrgScope, @Body() dto: SaveHrMatchesDto) {
    return this.hr.saveMatching(scope, dto);
  }

  /** What an import would do. Writes nothing. */
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  preview(@CurrentScope() scope: OrgScope, @Body() dto: PreviewHrImportDto) {
    return this.hr.preview(scope, dto?.overrides);
  }

  @Post('import')
  @HttpCode(HttpStatus.OK)
  runImport(@CurrentScope() scope: OrgScope, @CurrentUser() admin: AuthenticatedUser, @Body() dto: RunHrImportDto) {
    return this.hr.runImport(scope, admin, dto);
  }
}
