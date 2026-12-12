import { Module } from '@nestjs/common';

import { JourneyGateModule } from '@/modules/journeys/journey-gate.module';
import { MediaModule } from '@/modules/media/media.module';
import { TutorIngestModule } from '@/modules/ai-tutor/ingest/tutor-ingest.module';

import {
  AdminCourseResourceItemController,
  AdminCourseResourcesController,
  LearnerCourseResourcesController,
} from './course-resources.controller';
import { CourseResourcesRepository } from './course-resources.repository';
import { CourseResourcesService } from './course-resources.service';

/** Course-wide files (0110). Self-contained beside the courses module. */
@Module({
  imports: [MediaModule, JourneyGateModule, TutorIngestModule],
  controllers: [
    AdminCourseResourcesController,
    AdminCourseResourceItemController,
    LearnerCourseResourcesController,
  ],
  providers: [CourseResourcesService, CourseResourcesRepository],
})
export class CourseResourcesModule {}
