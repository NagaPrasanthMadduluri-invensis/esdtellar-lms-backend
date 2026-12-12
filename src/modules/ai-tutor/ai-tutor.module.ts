import { Module } from '@nestjs/common';

import { AiModule } from '@/modules/ai/ai.module';
import { LearnerModule } from '@/modules/learner/learner.module';

import { EmbeddingService } from './ingest/embedding.service';
import { TutorIngestModule } from './ingest/tutor-ingest.module';

import { AdminTutorPreviewController } from './admin-tutor-preview.controller';
import { TutorController } from './tutor.controller';
import { TutorRepository } from './tutor.repository';
import { TUTOR_EMBEDDER, TutorService } from './tutor.service';

/**
 * The learner's AI tutor (v2 docs/ai-tutor). Imports `LearnerModule` for the
 * ONE lesson-access rule and `AiModule` for the OpenRouter client and ledger.
 */
@Module({
  imports: [AiModule, LearnerModule, TutorIngestModule],
  controllers: [TutorController, AdminTutorPreviewController],
  // The query is embedded with the same model and size as the chunks. Without
  // the pgvector column the service never calls it (keyword search only).
  providers: [TutorService, TutorRepository, { provide: TUTOR_EMBEDDER, useExisting: EmbeddingService }],
  exports: [TutorService],
})
export class AiTutorModule {}
