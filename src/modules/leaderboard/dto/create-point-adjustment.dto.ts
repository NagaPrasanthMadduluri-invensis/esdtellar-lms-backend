import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export const ADJUSTMENT_REASON_MAX = 200;

/**
 * POST /admin/scoring/adjustments. The range depends on the mode (an add is
 * -100000..100000 and not zero, a set is 0..1000000), so the DTO checks the
 * widest range and the service applies the mode's own, with a 400.
 */
export class CreatePointAdjustmentDto {
  @Type(() => Number)
  @IsInt({ message: 'userId must be an integer' })
  @Min(1)
  userId!: number;

  @IsIn(['add', 'set'], { message: 'mode must be add or set' })
  mode!: 'add' | 'set';

  @Type(() => Number)
  @IsInt({ message: 'points must be a whole number' })
  @Min(-100000)
  @Max(1000000)
  points!: number;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1, { message: 'A reason is required' })
  @MaxLength(ADJUSTMENT_REASON_MAX, {
    message: `reason must be at most ${ADJUSTMENT_REASON_MAX} characters`,
  })
  reason!: string;
}
