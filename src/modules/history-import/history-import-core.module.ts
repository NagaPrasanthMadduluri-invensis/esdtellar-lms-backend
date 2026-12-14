import { Module } from '@nestjs/common';

import { ActivityModule } from '@/modules/activity/activity.module';
import { OrganizationsModule } from '@/modules/organizations/organizations.module';

import { HistoryImportQueue } from './history-import.queue';
import { HistoryImportRepository } from './history-import.repository';
import { HistoryImportService } from './history-import.service';

/**
 * The learning history import's service, repository and queue (0132), without
 * the controller: the worker imports this to run the jobs and housekeeping.
 */
@Module({
  imports: [ActivityModule, OrganizationsModule],
  providers: [HistoryImportService, HistoryImportRepository, HistoryImportQueue],
  exports: [HistoryImportService, HistoryImportQueue],
})
export class HistoryImportCoreModule {}
