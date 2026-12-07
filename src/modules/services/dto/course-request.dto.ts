import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

import {
  DELIVERY_MODES,
  MAX_COURSES_PER_REQUEST,
  PARTICIPANT_LEVELS,
  TRAINING_DURATIONS,
} from '@/common/edstellar-services';

const nullable = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/**
 * A request to train people on one or more courses from the Edstellar course
 * list. The courses come as public ids and are snapshotted by the service.
 * Organization, requester and contact email are never read from the body.
 */
export class CreateCourseRequestDto {
  @IsArray({ message: 'course_ids must be a list' })
  @ArrayMinSize(1, { message: 'course_ids must contain at least 1 course' })
  @ArrayMaxSize(MAX_COURSES_PER_REQUEST, {
    message: `course_ids must contain at most ${MAX_COURSES_PER_REQUEST} courses`,
  })
  @ArrayUnique({ message: 'course_ids must not repeat a course' })
  @IsUUID('all', { each: true, message: 'course_ids must be course ids' })
  course_ids!: string[];

  @Type(() => Number)
  @IsInt({ message: 'participants must be a whole number' })
  @Min(1, { message: 'participants must be at least 1' })
  @Max(10000, { message: 'participants must be 10000 or fewer' })
  participants!: number;

  @IsOptional()
  @IsIn(PARTICIPANT_LEVELS, {
    message: `participant_level must be one of: ${PARTICIPANT_LEVELS.join(', ')}`,
  })
  participant_level?: string;

  @IsIn(DELIVERY_MODES, {
    message: `delivery_mode must be one of: ${DELIVERY_MODES.join(', ')}`,
  })
  delivery_mode!: string;

  /** Required for on-site delivery. Ignored for virtual and hybrid. */
  @ValidateIf((o: CreateCourseRequestDto) => o.delivery_mode === 'onsite')
  @IsString({ message: 'city is required for on-site delivery' })
  @IsNotEmpty({ message: 'city is required for on-site delivery' })
  @MaxLength(80, { message: 'city must be 80 characters or fewer' })
  @Transform(nullable)
  city?: string;

  /** `YYYY-MM`. Exactly one of this and `start_date` is required (service). */
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'preferred_start_month must look like 2026-09',
  })
  preferred_start_month?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'start_date must look like 2026-09-15',
  })
  @IsISO8601({ strict: true }, { message: 'start_date must be a real date' })
  start_date?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'end_date must look like 2026-09-15',
  })
  @IsISO8601({ strict: true }, { message: 'end_date must be a real date' })
  end_date?: string;

  @IsOptional()
  @IsIn(TRAINING_DURATIONS, {
    message: `duration must be one of: ${TRAINING_DURATIONS.join(', ')}`,
  })
  duration?: string;

  /** Required when `duration` is `custom`. */
  @ValidateIf(
    (o: CreateCourseRequestDto) =>
      o.duration === 'custom' || (o.duration_note !== undefined && o.duration_note !== null),
  )
  @IsString({ message: 'duration_note is required for a custom duration' })
  @IsNotEmpty({ message: 'duration_note is required for a custom duration' })
  @MaxLength(80, { message: 'duration_note must be 80 characters or fewer' })
  @Transform(nullable)
  duration_note?: string;

  @IsOptional()
  @MaxLength(120, { message: 'contact_name must be 120 characters or fewer' })
  @Transform(nullable)
  contact_name?: string;

  @IsOptional()
  @Matches(/^[+0-9 ()-]{6,30}$/, {
    message: 'contact_phone must be a phone number',
  })
  @Transform(nullable)
  contact_phone?: string;

  @IsOptional()
  @MaxLength(1000, { message: 'notes must be 1000 characters or fewer' })
  @Transform(nullable)
  notes?: string;
}
