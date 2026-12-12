import { Module } from '@nestjs/common';

import { AiModule } from '@/modules/ai/ai.module';

import { ChunkWriter } from './chunk-writer';
import { EmbeddingService } from './embedding.service';
import { TutorIngestQueue } from './tutor-ingest.queue';
import { TutorIngestRepository } from './tutor-ingest.repository';

/**
 * The AI tutor's content index — the LIGHT half, safe to import from content
 * modules (courses, media, course resources, organizations) for their hooks:
 * it depends on nothing but the database, config and the AI ledger, so it
 * cannot form a cycle with them.
 *
 * Exports:
 *  - `TutorIngestQueue` — the enqueue/remove API the hooks call;
 *  - `ChunkWriter`, `EmbeddingService` — reused by the tutor's answer side;
 *  - `TutorIngestRepository` — to `TutorIngestWorkerModule` only, the other
 *    half of this same capability (§3.2 applies between capabilities).
 *
 * The reader that opens files from R2 lives in `TutorIngestWorkerModule`.
 */
@Module({
  imports: [AiModule],
  providers: [TutorIngestQueue, ChunkWriter, EmbeddingService, TutorIngestRepository],
  exports: [TutorIngestQueue, ChunkWriter, EmbeddingService, TutorIngestRepository],
})
export class TutorIngestModule {}
