import { Module } from '@nestjs/common';

import { NotificationsModule } from '@/modules/notifications/notifications.module';

import { ActivityModule } from '@/modules/activity/activity.module';

import { ScormModule } from '../scorm/scorm.module';
import { MediaModule } from '@/modules/media/media.module';
import { TutorIngestModule } from '@/modules/ai-tutor/ingest/tutor-ingest.module';

import {
  AssignmentsController,
  CoursesController,
  LessonsController,
  ModulesController,
  ResourcesController,
} from './courses.controller';
import { CoursesRepository } from './courses.repository';
import { CoursesService } from './courses.service';

@Module({
  imports: [ActivityModule, MediaModule, ScormModule, NotificationsModule, TutorIngestModule],
  controllers: [
    CoursesController,
    ModulesController,
    LessonsController,
    ResourcesController,
    AssignmentsController,
  ],
  providers: [CoursesService, CoursesRepository],
  exports: [CoursesService],
})
export class CoursesModule {}
