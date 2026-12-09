import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * `GET /learner/progress/range?from=&to=[&view=manager]`.
 *
 * The dates are only checked to be short strings here, on purpose: whether
 * they are real days, in order, not in the future and within 12 months is
 * the range rule (`range.ts`), which answers 422 with a code and the field
 * that is wrong. A pipe failure would be a 400 without either.
 */
export class RangeQueryDto {
  @IsOptional()
  @IsString({ message: 'from must be a date (YYYY-MM-DD)' })
  @MaxLength(10, { message: 'from must be a date (YYYY-MM-DD)' })
  from?: string;

  @IsOptional()
  @IsString({ message: 'to must be a date (YYYY-MM-DD)' })
  @MaxLength(10, { message: 'to must be a date (YYYY-MM-DD)' })
  to?: string;

  /** `manager`: exactly what the manager would see (no department peers). */
  @IsOptional()
  @IsIn(['manager'], { message: 'view must be manager' })
  view?: 'manager';
}
