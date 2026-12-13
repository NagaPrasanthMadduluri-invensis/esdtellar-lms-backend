import { Module } from '@nestjs/common';

import { ActivityModule } from '@/modules/activity/activity.module';

import { CertificatesModule } from '@/modules/certificates/certificates.module';
import { CompetenciesModule } from '@/modules/competencies/competencies.module';

import {
  AdminAssessmentsController,
  AllAssessmentsController,
  AssessmentGradingController,
  CourseAssessmentsController,
  LearnerAssessmentsController,
  QuestionsController,
} from './assessments.controller';
import { AssessmentsRepository } from './assessments.repository';
import { AssessmentsService } from './assessments.service';
import { JourneyGateModule } from '@/modules/journeys/journey-gate.module';
import { JourneysModule } from '@/modules/journeys/journeys.module';
import { OverdueLockModule } from '@/modules/due-date-extensions/overdue-lock.module';

/** Imports CertificatesModule so a passing attempt can auto-issue a certificate. */
@Module({
  imports: [ActivityModule, CertificatesModule, CompetenciesModule, JourneysModule, JourneyGateModule, OverdueLockModule],
  controllers: [
    AllAssessmentsController,
    CourseAssessmentsController,
    AdminAssessmentsController,
    QuestionsController,
    AssessmentGradingController,
    LearnerAssessmentsController,
  ],
  providers: [AssessmentsService, AssessmentsRepository],
  // The admin AI assistant's course check reads questions through the service.
  exports: [AssessmentsService],
})
export class AssessmentsModule {}
