import { Module } from '@nestjs/common';

import { HistoryImportCoreModule } from './history-import-core.module';
import { HistoryImportController } from './history-import.controller';
import { ImportTooLargeInterceptor } from './history-upload.interceptor';

/**
 * Learning history import (0128, BACKEND_STRUCTURE §10.93 (v2)): admins upload
 * the CSV or Excel export of an old LMS; each row becomes an External
 * completion (`source = 'import'`). The admin API; the jobs run in the worker.
 */
@Module({
  imports: [HistoryImportCoreModule],
  controllers: [HistoryImportController],
  providers: [ImportTooLargeInterceptor],
})
export class HistoryImportModule {}
