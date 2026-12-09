import { Module } from '@nestjs/common';

import { ActivityModule } from '@/modules/activity/activity.module';
import { LearnerModule } from '@/modules/learner/learner.module';
import { LearningHoursModule } from '@/modules/learning-hours/learning-hours.module';
import { NotificationsModule } from '@/modules/notifications/notifications.module';

import { LearnerProgressRangeController } from './learner-progress-range.controller';
import { ProgressRangeRepository } from './progress-range.repository';
import { ProgressRangeService } from './progress-range.service';
import { ProgressShareViewController } from './progress-share-view.controller';
import { ProgressSharesRepository } from './progress-shares.repository';
import { ProgressSharesService } from './progress-shares.service';

/**
 * My progress by date range, and "Share with my manager" (0100).
 *
 * A module of its own rather than more of LearnerModule: it reads courses
 * through LearnerService and hours through LearningHoursService (§3.2), so
 * the range page can never define a course's state or an hour differently
 * from the pages that already show them. Nothing imports this module, so
 * there is no cycle.
 */
@Module({
  imports: [LearnerModule, LearningHoursModule, NotificationsModule, ActivityModule],
  controllers: [LearnerProgressRangeController, ProgressShareViewController],
  providers: [
    ProgressRangeService,
    ProgressRangeRepository,
    ProgressSharesService,
    ProgressSharesRepository,
  ],
})
export class ProgressRangeModule {}
