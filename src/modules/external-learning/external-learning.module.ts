import { Module } from '@nestjs/common';

import { ExternalLearningRepository } from './external-learning.repository';
import { ExternalLearningService } from './external-learning.service';
import { LearnerExternalLearningController } from './learner-external-learning.controller';

/**
 * Learning done elsewhere (0130). The hours it adds are read by
 * LearningHoursRepository straight from the table (one definition of an
 * hour); this module owns the learner's CRUD and the admin record list.
 */
@Module({
  controllers: [LearnerExternalLearningController],
  providers: [ExternalLearningService, ExternalLearningRepository],
  exports: [ExternalLearningService],
})
export class ExternalLearningModule {}
