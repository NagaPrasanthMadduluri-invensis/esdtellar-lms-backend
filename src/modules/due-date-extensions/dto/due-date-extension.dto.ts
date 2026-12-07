import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

import {
  EXTENSION_NOTE_MAX,
  EXTENSION_REASON_MAX,
  EXTENSION_REASON_MIN,
  EXTENSION_STATUSES,
} from '@/common/due-date-extensions';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Learner: "ask for more time". Messages lead with the field (`errors.reason`). */
export class RequestExtensionDto {
  @Transform(trim)
  @IsString({ message: 'reason is required' })
  @MinLength(EXTENSION_REASON_MIN, {
    message: `reason must be at least ${EXTENSION_REASON_MIN} characters`,
  })
  @MaxLength(EXTENSION_REASON_MAX, {
    message: `reason must be ${EXTENSION_REASON_MAX} characters or fewer`,
  })
  reason!: string;
}

/** Admin: approve (with a new date) or decline (optional note). */
export class DecideExtensionDto {
  @IsBoolean({ message: 'approve must be true or false' })
  approve!: boolean;

  @IsOptional()
  @IsString({ message: 'due_date must be a date (YYYY-MM-DD)' })
  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'due_date must be a date (YYYY-MM-DD)',
  })
  due_date?: string;

  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const t = value.trim();
    return t === '' ? null : t;
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'note must be text' })
  @MaxLength(EXTENSION_NOTE_MAX, {
    message: `note must be ${EXTENSION_NOTE_MAX} characters or fewer`,
  })
  note?: string | null;
}

export class ListExtensionRequestsQueryDto {
  @IsOptional()
  @IsIn(EXTENSION_STATUSES as unknown as string[], {
    message: 'status must be pending, approved or declined',
  })
  status?: (typeof EXTENSION_STATUSES)[number];

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit must be a whole number' })
  @Min(1, { message: 'limit must be at least 1' })
  @Max(100, { message: 'limit must be 100 or fewer' })
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'offset must be a whole number' })
  @Min(0, { message: 'offset must be 0 or more' })
  offset?: number;
}
