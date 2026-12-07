import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';

import { PlatformAdmin } from '@/common/decorators';
import { PublicIdService } from '@/database/public-id.service';

import { SaveHrisConnectionDto } from './dto/hris.dto';
import { HrisService } from './hris.service';

/**
 * HR sync from the HRIS Hub, run by EDSTELLAR for one organization (0092).
 *
 * A delegated route (§5.2.1): the organization is in the path, which is safe
 * only because `@PlatformAdmin()` has already established the caller runs the
 * platform. The service resolves it through `OrganizationsService.scopeFor`,
 * so an unknown id is a 404.
 */
@Controller('platform/organizations/:organizationId/hris')
@PlatformAdmin()
export class PlatformHrisController {
  constructor(
    private readonly hris: HrisService,
    private readonly publicId: PublicIdService,
  ) {}

  /** The path carries the organization's public UUID (0046) or its id. */
  private org(param: string): Promise<number> {
    return this.publicId.resolveIdOrThrow('organizations', param);
  }

  @Get()
  async status(@Param('organizationId') organizationId: string) {
    return this.hris.status(await this.org(organizationId));
  }

  /** Save (or replace) the Hub company and key. The Hub must accept them. */
  @Put()
  async connect(
    @Param('organizationId') organizationId: string,
    @Body() dto: SaveHrisConnectionDto,
  ) {
    return this.hris.connect(await this.org(organizationId), dto);
  }

  @Delete()
  async disconnect(@Param('organizationId') organizationId: string) {
    return this.hris.disconnect(await this.org(organizationId));
  }

  /** What a sync would do. Writes nothing. */
  @Post('preview')
  @HttpCode(200)
  async preview(@Param('organizationId') organizationId: string) {
    return this.hris.preview(await this.org(organizationId));
  }

  /** Run the sync now (recomputes the plan from a fresh read of the Hub). */
  @Post('sync')
  @HttpCode(200)
  async sync(@Param('organizationId') organizationId: string) {
    return this.hris.sync(await this.org(organizationId));
  }
}
