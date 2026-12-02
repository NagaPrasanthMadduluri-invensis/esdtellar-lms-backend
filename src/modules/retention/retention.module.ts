import { Module } from '@nestjs/common';

import { AlertsModule } from '@/modules/alerts/alerts.module';
import { XapiStoreModule } from '@/modules/xapi/storage/xapi-store.module';

import { RetentionRepository } from './retention.repository';
import { RetentionFilesService } from './retention-files.service';
import { RetentionService } from './retention.service';

/**
 * Data-retention sweep. No controller — driven by the worker's cron only, so
 * it is imported by WorkerModule and not AppModule (the API never runs it).
 * DatabaseModule is @Global, so the repository needs no explicit import.
 */
@Module({
  imports: [AlertsModule, XapiStoreModule],
  providers: [RetentionRepository, RetentionService, RetentionFilesService],
  exports: [RetentionService],
})
export class RetentionModule {}
