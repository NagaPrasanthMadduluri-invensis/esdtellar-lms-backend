import { Module } from '@nestjs/common';

import { LearnerNotesController } from './learner-notes.controller';
import { LessonNotesRepository } from './lesson-notes.repository';
import { LessonNotesService } from './lesson-notes.service';

/**
 * Private lesson notes (0128). A module of its own: it reads only its own
 * table plus the assignment check, and nothing else imports it.
 */
@Module({
  controllers: [LearnerNotesController],
  providers: [LessonNotesService, LessonNotesRepository],
})
export class LessonNotesModule {}
