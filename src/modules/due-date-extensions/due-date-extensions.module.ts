import { Module } from '@nestjs/common';

import { ActivityModule } from '@/modules/activity/activity.module';
import { NotificationsModule } from '@/modules/notifications/notifications.module';

import { AdminDueDateExtensionsController } from './admin-due-date-extensions.controller';
import { DueDateExtensionsRepository } from './due-date-extensions.repository';
import { DueDateExtensionsService } from './due-date-extensions.service';
import { LearnerDueDateExtensionsController } from './learner-due-date-extensions.controller';
import { OverdueLockModule } from './overdue-lock.module';

/** Learner "ask for more time" and the Admin decision (0098). */
@Module({
  imports: [OverdueLockModule, NotificationsModule, ActivityModule],
  controllers: [LearnerDueDateExtensionsController, AdminDueDateExtensionsController],
  providers: [DueDateExtensionsService, DueDateExtensionsRepository],
})
export class DueDateExtensionsModule {}
