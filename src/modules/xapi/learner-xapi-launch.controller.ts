import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';

import { CurrentScope, CurrentUser } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';

import { LaunchXapiDto } from './dto/launch.dto';
import { XapiService } from './xapi.service';

/**
 * Launching an xAPI package (Tin Can or cmi5) for the signed-in learner (0091).
 * Not role-restricted, exactly like `learner/scorm`: access is the learner's
 * own assignment or enrolment, checked by ScormService with the journey gate.
 * `endpoint` is this LRS's public URL as the browser knows it (the client holds
 * the public API origin, the server may sit behind a proxy).
 */
@Controller('learner/xapi')
export class LearnerXapiLaunchController {
  constructor(
    private readonly xapi: XapiService,
    private readonly publicId: PublicIdService,
  ) {}

  @Post('launch/:packageId')
  @HttpCode(HttpStatus.OK)
  async launch(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('packageId') packageIdParam: string,
    @Body() dto: LaunchXapiDto,
  ) {
    const packageId = await this.publicId.resolveIdOrThrow('scorm_packages', packageIdParam);
    return this.xapi.launch(scope, user, packageId, dto.endpoint);
  }
}
