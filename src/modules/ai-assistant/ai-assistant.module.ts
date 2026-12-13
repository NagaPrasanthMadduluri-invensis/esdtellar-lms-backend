import { Module } from '@nestjs/common';

import { ActivityModule } from '@/modules/activity/activity.module';
import { AiModule } from '@/modules/ai/ai.module';
import { AiInsightsModule } from '@/modules/ai-insights/ai-insights.module';
import { TutorReadinessModule } from '@/modules/ai-tutor/readiness/tutor-readiness.module';
import { AssessmentsModule } from '@/modules/assessments/assessments.module';
import { EngagementModule } from '@/modules/engagement/engagement.module';
import { ReportsModule } from '@/modules/reports/reports.module';

import { AssistantRunnerService } from './assistant-runner.service';
import { AssistantController } from './assistant.controller';
import { AssistantRepository } from './assistant.repository';
import { AssistantService } from './assistant.service';

/**
 * The admin AI learning assistant (v2 docs/ai-tutor/06). Reuses the AI client
 * and ledger (AiModule) and calls the existing report services (Reports,
 * AI insights) rather than querying learner data of its own.
 */
@Module({
  imports: [AiModule, ReportsModule, AiInsightsModule, ActivityModule, TutorReadinessModule, AssessmentsModule, EngagementModule],
  controllers: [AssistantController],
  providers: [AssistantService, AssistantRunnerService, AssistantRepository],
})
export class AiAssistantModule {}
