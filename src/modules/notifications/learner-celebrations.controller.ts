import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';

import { CurrentUser, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';

import { MarkCelebratedDto } from './dto/celebrations.dto';
import { NotificationsService } from './notifications.service';

/**
 * The Learner Home achievement celebration (owner request 2026-12-03).
 *
 * Learners only. Nothing here takes a user id: the repository puts the
 * caller's `user_id` in every predicate, so one learner can never read or
 * spend another's celebrations (another person's id reads as not found,
 * 404).
 */
@Controller('learner/celebrations')
@Roles('learner')
export class LearnerCelebrationsController {
  constructor(private readonly notifications: NotificationsService) {}

  /** Achievements not celebrated yet, oldest first, and when the last one played. */
  @Get()
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.notifications.celebrations(user.userId);
  }

  /** Marks them played, before they play: never replayed on refresh or another device. */
  @Post('done')
  @HttpCode(HttpStatus.OK)
  done(@CurrentUser() user: AuthenticatedUser, @Body() dto: MarkCelebratedDto) {
    return this.notifications.markCelebrated(user.userId, dto.ids);
  }
}
