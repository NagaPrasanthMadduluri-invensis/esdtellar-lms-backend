import { IsIn, ValidateIf } from 'class-validator';

import { WEEKLY_GOAL_OPTIONS } from '@/common/hours-goal';

/**
 * The learner's own weekly goal (0099). One of the four reference options in
 * minutes, or null for "No weekly goal".
 */
export class SetWeeklyGoalDto {
  @ValidateIf((_, value) => value !== null)
  @IsIn(WEEKLY_GOAL_OPTIONS as unknown as number[], {
    message: `minutes must be one of ${WEEKLY_GOAL_OPTIONS.join(', ')}, or null for no weekly goal`,
  })
  minutes!: number | null;
}
