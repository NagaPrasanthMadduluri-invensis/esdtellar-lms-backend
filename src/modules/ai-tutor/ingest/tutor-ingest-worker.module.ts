import { Module } from '@nestjs/common';

import { AiModule } from '@/modules/ai/ai.module';
import { MediaModule } from '@/modules/media/media.module';

import { TutorIngestModule } from './tutor-ingest.module';
import { TutorIngestService } from './tutor-ingest.service';
import { TutorVideoService } from './video/tutor-video.service';
import { TutorVisionService } from './vision/tutor-vision.service';

/**
 * The AI tutor's ingestion worker: reads lesson bodies, captions, files,
 * caption-free videos, pictures and package narration (R2, through MediaModule's one client; models through
 * AiModule's client) and writes the index. The pg-boss
 * consumer that calls it is registered by `PgBossService` in the worker
 * process only; the API imports this module so an e2e test (and, later, an
 * admin "re-read now") can run a read in-process.
 */
@Module({
  imports: [TutorIngestModule, MediaModule, AiModule],
  providers: [TutorIngestService, TutorVideoService, TutorVisionService],
  exports: [TutorIngestService, TutorIngestModule],
})
export class TutorIngestWorkerModule {}
