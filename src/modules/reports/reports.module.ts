import { CompetenciesModule } from '@/modules/competencies/competencies.module';
import { Module } from '@nestjs/common';

import { OrgOptionsModule } from '@/modules/org-options/org-options.module';

import { ActivityModule } from '@/modules/activity/activity.module';
import { LeaderboardModule } from '@/modules/leaderboard/leaderboard.module';
import { LearningHoursModule } from '@/modules/learning-hours/learning-hours.module';
import { NotificationsModule } from '@/modules/notifications/notifications.module';

import { AnalyticsRepository } from './analytics.repository';
import { AnalyticsService } from './analytics.service';
import { InsightsRepository } from './insights.repository';
import { InsightsService } from './insights.service';
import { ReportsController } from './reports.controller';
import { SpreadsheetService } from './spreadsheet.service';

/**
 * SpreadsheetService is exported because the users module reuses it for the
 * bulk-upload template download.
 */
@Module({
  imports: [ActivityModule, LearningHoursModule, LeaderboardModule, OrgOptionsModule, NotificationsModule, CompetenciesModule],
  controllers: [ReportsController],
  providers: [
    AnalyticsService,
    AnalyticsRepository,
    InsightsService,
    InsightsRepository,
    SpreadsheetService,
  ],
  // AnalyticsService is exported so the AI Insights admin vertical can reuse the
  // ONE org aggregate (completion rate, dept roll-up, overdue) rather than
  // writing a second one (§10.54). Nothing else outside this module injects it.
  // InsightsService (group / individual / comparison reports) and its
  // repository are exported for the admin AI assistant (v2 docs/ai-tutor/06),
  // which runs the same report builders the Reports page runs.
  exports: [SpreadsheetService, AnalyticsService, InsightsService, InsightsRepository],
})
export class ReportsModule {}
