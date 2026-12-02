import { Module } from '@nestjs/common';

import { ActivityModule } from '@/modules/activity/activity.module';
import { OrganizationsModule } from '@/modules/organizations/organizations.module';
import { ScormModule } from '@/modules/scorm/scorm.module';

import { AdminIntegrationsController } from './admin-integrations.controller';
import { LearnerExternalCompletionsController } from './learner-external-completions.controller';
import { LearnerXapiLaunchController } from './learner-xapi-launch.controller';
import { LrsController } from './lrs.controller';
import { XapiStoreModule } from './storage/xapi-store.module';
import { XapiClientGuard } from './xapi-client.guard';
import { XapiRepository } from './xapi.repository';
import { XapiService } from './xapi.service';

/**
 * xAPI receive (0090): Spectra LMS as a Learning Record Store. Three audiences,
 * three controllers (§2.2): the provider's server (LRS), the admin who manages
 * connections and unmatched statements, and the learner who reads their own
 * External completions. Raw statements live in R2 (XapiStoreModule); Postgres
 * keeps an index row per statement.
 *
 * xAPI packages (0091): imports ScormModule so launched Tin Can and cmi5
 * content is gated and scored by the SAME ScormService path as SCORM. No
 * cycle: ScormModule does not import this module.
 */
@Module({
  imports: [ActivityModule, OrganizationsModule, XapiStoreModule, ScormModule],
  controllers: [LrsController, AdminIntegrationsController, LearnerExternalCompletionsController, LearnerXapiLaunchController],
  providers: [XapiService, XapiRepository, XapiClientGuard],
})
export class XapiModule {}
