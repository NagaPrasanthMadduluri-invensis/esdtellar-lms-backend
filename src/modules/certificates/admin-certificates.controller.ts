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
  Query,
} from '@nestjs/common';

import {
  CurrentScope,
  CurrentUser,
  Permissions,
  Roles,
} from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { CertificatesService } from './certificates.service';
import { IssueCertificateDto } from './dto/issue-certificate.dto';
import { ListCertificatesQueryDto } from './dto/list-certificates-query.dto';

@Controller('admin/certificates')
@Roles('admin')
export class AdminCertificatesController {
  constructor(private readonly certificates: CertificatesService) {}

  @Get()
  @Permissions('view_certificates')
  async list(
    @Query() query: ListCertificatesQueryDto,
    @CurrentScope() scope: OrgScope,
  ) {
    return {
      certificates: await this.certificates.listForAdmin(scope, {
        userId: query.userId,
        courseId: query.courseId,
      }),
    };
  }

  /**
   * Manual issue. Auto-issue still runs on completion — this is the override
   * for what it cannot see, and it records who granted it.
   */
  /**
   * One certificate's full document, for the preview on Issued Certificates
   * (2026-11-30): the same payload the learner's own view gets. Another
   * organization's certificate is a 404.
   */
  @Get(':id')
  @Permissions('view_certificates')
  async detail(
    @Param('id', ParseIntPipe) id: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return { certificate: await this.certificates.getForAdmin(scope, id) };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Permissions('manage_certificates')
  async issue(
    @Body() dto: IssueCertificateDto,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    return {
      ok: true,
      certificate: await this.certificates.issueManually(
        scope,
        dto.userId,
        dto.courseId,
        admin.userId,
        admin,
      ),
    };
  }

  /** Soft revoke — sets is_revoked/revoked_at/revoked_by. Never deletes a row. */
  @Delete(':id')
  @Permissions('manage_certificates')
  async revoke(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    await this.certificates.revoke(scope, id, admin.userId, admin);
    return { ok: true };
  }

  /** Reinstate a revoked certificate. 409 when it is not currently revoked. */
  @Patch(':id')
  @Permissions('manage_certificates')
  async reinstate(
    @Param('id', ParseIntPipe) id: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return {
      ok: true,
      certificate: await this.certificates.reinstate(scope, id),
    };
  }
}
