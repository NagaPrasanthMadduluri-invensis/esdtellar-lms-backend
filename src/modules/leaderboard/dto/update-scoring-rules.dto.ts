import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { SCORING_POINTS_MAX, SCORING_POINTS_MIN } from '@/modules/leaderboard/points';

/**
 * One rule in a Save. `points` is not read for the learning path rule (each
 * path carries its own bonus), so it is not required there. Whether `key` is a
 * real rule is a catalogue question the service answers with a 422.
 */
export class ScoringRuleInputDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  key!: string;

  @ValidateIf((rule: ScoringRuleInputDto) => rule.key !== 'journey_completed')
  @IsInt({ message: 'points must be a whole number' })
  @Min(SCORING_POINTS_MIN, { message: `points must be at least ${SCORING_POINTS_MIN}` })
  @Max(SCORING_POINTS_MAX, { message: `points must be at most ${SCORING_POINTS_MAX}` })
  points?: number;

  @IsBoolean()
  enabled!: boolean;
}

/** PUT /admin/scoring/rules. Rules left out keep their current value. */
export class UpdateScoringRulesDto {
  @IsBoolean()
  gamificationEnabled!: boolean;

  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ScoringRuleInputDto)
  rules!: ScoringRuleInputDto[];
}
