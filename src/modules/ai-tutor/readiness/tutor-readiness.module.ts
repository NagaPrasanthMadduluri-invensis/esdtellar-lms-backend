import { Module } from '@nestjs/common';

import { AdminTutorReadinessController } from './admin-tutor-readiness.controller';
import { TutorReadinessRepository } from './tutor-readiness.repository';
import { TutorReadinessService } from './tutor-readiness.service';

/** Admin view of the AI tutor's content index (read-only). */
@Module({
  controllers: [AdminTutorReadinessController],
  providers: [TutorReadinessService, TutorReadinessRepository],
  // The admin AI assistant's course content check reads the same readiness.
  exports: [TutorReadinessService],
})
export class TutorReadinessModule {}
