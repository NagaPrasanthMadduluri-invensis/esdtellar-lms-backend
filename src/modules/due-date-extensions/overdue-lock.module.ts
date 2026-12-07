import { Module } from '@nestjs/common';

import { OverdueLockRepository } from './overdue-lock.repository';
import { OverdueLockService } from './overdue-lock.service';

/**
 * The due-date lock, on its own, with no dependencies but the database.
 *
 * Separate from `DueDateExtensionsModule` for the reason `JourneyGateModule`
 * is separate from `JourneysModule`: every module that delivers or records
 * course progress has to ask it, including ones the request module's own
 * imports reach. Importing the full module there would be a cycle.
 */
@Module({
  providers: [OverdueLockService, OverdueLockRepository],
  exports: [OverdueLockService],
})
export class OverdueLockModule {}
