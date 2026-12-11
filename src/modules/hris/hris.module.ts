import { Module } from '@nestjs/common';

import { AuthModule } from '@/modules/auth/auth.module';
import { OrganizationsModule } from '@/modules/organizations/organizations.module';
import { RolesModule } from '@/modules/roles/roles.module';
import { SeatsModule } from '@/modules/seats/seats.module';

import { HrisHubClient } from './hris-hub.client';
import { HrisRepository } from './hris.repository';
import { HrisService } from './hris.service';
import { PlatformHrisController } from './platform-hris.controller';

/**
 * HR sync from the HRIS Hub (specs/hris-sync.md). AuthModule for the welcome
 * email (PasswordResetService). Exports the plan's writer and repository for
 * the direct HR import (modules/hr-integrations, 0120).
 */
@Module({
  imports: [AuthModule, OrganizationsModule, RolesModule, SeatsModule],
  controllers: [PlatformHrisController],
  providers: [HrisService, HrisRepository, HrisHubClient],
  exports: [HrisService, HrisRepository],
})
export class HrisModule {}
