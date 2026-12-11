import { Transform, Type } from 'class-transformer';
import { IsArray, IsInt, IsOptional, IsString, Matches, MinLength } from 'class-validator';
import { DUE_DATE_RE } from '@/modules/courses/dto/course.dto';

const nullable = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Exactly one of `user_ids` / `department` is expected — enforced in
 * `JourneysService.assign`, not here, because "at least one of two optional
 * fields" is a cross-field rule `class-validator`'s decorators do not express
 * cleanly, and the 422 message is clearer written out by hand.
 */
export class AssignJourneyDto {
  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true, message: 'user_ids must contain integers' })
  user_ids?: number[];

  /** Assigns every active learner in the department when user_ids is absent. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  department?: string;

  /**
   * The path's courses carry L&D's due date (owner 2026-12-08). Optional
   * since 0109 ONLY when the path has `due_within_days`: then a missing date
   * is the enrolment day + N. A path without a default still needs one, and
   * `JourneysService.assign` answers 400 "Choose a due date" as before.
   */
  @IsOptional()
  @IsString({ message: 'Choose a due date' })
  @Matches(DUE_DATE_RE, { message: 'due_date must be a date (YYYY-MM-DD)' })
  due_date?: string;
}
