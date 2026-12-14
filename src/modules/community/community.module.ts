import { Module } from '@nestjs/common';

import { NotificationsModule } from '@/modules/notifications/notifications.module';
import { FilesModule } from '@/modules/files/files.module';

import { AdminCommunityController } from './admin-community.controller';
import { CommunityReportsRepository } from './community-reports.repository';
import { CommunityReportsService } from './community-reports.service';
import { CommunityRepository } from './community.repository';
import { CommunityService } from './community.service';
import { LearnerCommunityController } from './learner-community.controller';

/**
 * Learning Community (0049): a per-organization space for questions,
 * achievements and discussions, with replies, responses (0073) and quick
 * reactions (0073), open to learners and admins alike. Imports
 * `NotificationsModule` to tell a post's author about new replies.
 */
@Module({
  imports: [NotificationsModule, FilesModule],
  controllers: [LearnerCommunityController, AdminCommunityController],
  providers: [CommunityService, CommunityRepository, CommunityReportsService, CommunityReportsRepository],
})
export class CommunityModule {}
