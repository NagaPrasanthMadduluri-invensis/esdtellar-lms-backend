import { IsInt, Max, Min, ValidateIf } from 'class-validator';

/**
 * The learner's own weekly goal (0099). Minutes, or null for "No weekly goal".
 * The service checks the value is one of the four reference options or the
 * organisation's weekly pace (owner, 2026-12-08), which depends on the org's
 * yearly goal and so cannot be a fixed list here.
 */
export class SetWeeklyGoalDto {
  @ValidateIf((_, value) => value !== null)
  @IsInt({ message: 'minutes must be a whole number of minutes, or null for no weekly goal' })
  @Min(5, { message: 'minutes must be at least 5' })
  @Max(600, { message: 'minutes must be at most 600' })
  minutes!: number | null;
}
