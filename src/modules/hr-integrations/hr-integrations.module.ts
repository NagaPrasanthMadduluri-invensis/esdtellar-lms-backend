import { Module } from '@nestjs/common';

import { ActivityModule } from '@/modules/activity/activity.module';
import { AiModule } from '@/modules/ai/ai.module';
import { HrisModule } from '@/modules/hris/hris.module';
import { SeatsModule } from '@/modules/seats/seats.module';
import { UsersModule } from '@/modules/users/users.module';

import { HrIntegrationsController } from './hr-integrations.controller';
import { HrIntegrationsRepository } from './hr-integrations.repository';
import { HrIntegrationsService } from './hr-integrations.service';

/**
 * Direct HR system imports (0120): BambooHR, Breathe HR and Workable, run by
 * the organization's admin. Reuses the HRIS Hub sync's plan and writer
 * (HrisModule) and UsersService to deactivate leavers the admin ticks.
 */
@Module({
  imports: [ActivityModule, AiModule, HrisModule, SeatsModule, UsersModule],
  controllers: [HrIntegrationsController],
  providers: [HrIntegrationsService, HrIntegrationsRepository],
})
export class HrIntegrationsModule {}
