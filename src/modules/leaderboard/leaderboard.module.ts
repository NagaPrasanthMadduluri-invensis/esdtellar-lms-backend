import { Module } from '@nestjs/common';

import { ActivityModule } from '@/modules/activity/activity.module';
import { NotificationsModule } from '@/modules/notifications/notifications.module';

import { AdminScoringController } from './admin-scoring.controller';
import { LeaderboardRepository } from './leaderboard.repository';
import { LeaderboardService } from './leaderboard.service';
import { ScoringRepository } from './scoring.repository';
import { ScoringService } from './scoring.service';

/**
 * One ranking, read by the learner and admin boards alike, plus the editable
 * scoring rules and manual adjustments (0095). Exports the services only.
 */
@Module({
  imports: [ActivityModule, NotificationsModule],
  controllers: [AdminScoringController],
  providers: [LeaderboardService, LeaderboardRepository, ScoringService, ScoringRepository],
  exports: [LeaderboardService, ScoringService],
})
export class LeaderboardModule {}
