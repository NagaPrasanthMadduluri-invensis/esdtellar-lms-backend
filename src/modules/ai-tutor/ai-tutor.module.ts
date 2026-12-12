import { Module } from '@nestjs/common';

import { AiModule } from '@/modules/ai/ai.module';
import { LearnerModule } from '@/modules/learner/learner.module';

import { TutorController } from './tutor.controller';
import { TutorRepository } from './tutor.repository';
import { TutorService } from './tutor.service';

/**
 * The learner's AI tutor (v2 docs/ai-tutor). Imports `LearnerModule` for the
 * ONE lesson-access rule and `AiModule` for the OpenRouter client and ledger.
 */
@Module({
  imports: [AiModule, LearnerModule],
  controllers: [TutorController],
  providers: [TutorService, TutorRepository],
  exports: [TutorService],
})
export class AiTutorModule {}
