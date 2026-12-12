import { Module } from '@nestjs/common';

import { MediaModule } from '@/modules/media/media.module';

import { TutorIngestModule } from './tutor-ingest.module';
import { TutorIngestService } from './tutor-ingest.service';

/**
 * The AI tutor's ingestion worker: reads lesson bodies, captions and files
 * (R2, through MediaModule's one client) and writes the index. The pg-boss
 * consumer that calls it is registered by `PgBossService` in the worker
 * process only; the API imports this module so an e2e test (and, later, an
 * admin "re-read now") can run a read in-process.
 */
@Module({
  imports: [TutorIngestModule, MediaModule],
  providers: [TutorIngestService],
  exports: [TutorIngestService, TutorIngestModule],
})
export class TutorIngestWorkerModule {}
