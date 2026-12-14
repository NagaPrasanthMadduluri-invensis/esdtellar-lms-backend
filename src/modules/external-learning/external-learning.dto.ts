import { Transform } from 'class-transformer';
import {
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

export const EXTERNAL_KINDS = ['course', 'book', 'article', 'video', 'podcast', 'event', 'other'] as const;
export type ExternalKind = (typeof EXTERNAL_KINDS)[number];
export const EXTERNAL_LIMITS = { max_minutes_per_item: 480, min_minutes_per_item: 5, max_days_back: 365 } as const;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** Trimmed; an empty string becomes null (clears an optional field). */
const trimToNull = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  return t === '' ? null : t;
};
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const HTTP_URL = /^https?:\/\/[^\s]+$/i;

/** Log one piece of learning done elsewhere. Date and range rules are checked in the service. */
export class CreateExternalLearningDto {
  @Transform(trim)
  @IsString({ message: 'title is required' })
  @MinLength(1, { message: 'title is required' })
  @MaxLength(200, { message: 'title must be 200 characters or fewer' })
  title!: string;

  @IsIn(EXTERNAL_KINDS as unknown as string[], { message: `kind must be one of ${EXTERNAL_KINDS.join(', ')}` })
  kind!: ExternalKind;

  @Transform(trimToNull)
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'provider must be text' })
  @MaxLength(200, { message: 'provider must be 200 characters or fewer' })
  provider?: string | null;

  @Transform(trimToNull)
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'url must be a web address starting with http:// or https://' })
  @MaxLength(2000, { message: 'url must be 2000 characters or fewer' })
  @Matches(HTTP_URL, { message: 'url must be a web address starting with http:// or https://' })
  url?: string | null;

  @IsInt({ message: 'minutes must be a whole number' })
  @Min(EXTERNAL_LIMITS.min_minutes_per_item, { message: `minutes must be at least ${EXTERNAL_LIMITS.min_minutes_per_item}` })
  @Max(EXTERNAL_LIMITS.max_minutes_per_item, { message: `minutes must be at most ${EXTERNAL_LIMITS.max_minutes_per_item}` })
  minutes!: number;

  @IsString({ message: 'completed_on must be a date (YYYY-MM-DD)' })
  @Matches(DAY, { message: 'completed_on must be a date (YYYY-MM-DD)' })
  completed_on!: string;

  @Transform(trimToNull)
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'note must be text' })
  @MaxLength(1000, { message: 'note must be 1000 characters or fewer' })
  note?: string | null;
}

/** The same fields, each optional. */
export class UpdateExternalLearningDto {
  @Transform(trim)
  @IsOptional()
  @IsString({ message: 'title is required' })
  @MinLength(1, { message: 'title is required' })
  @MaxLength(200, { message: 'title must be 200 characters or fewer' })
  title?: string;

  @IsOptional()
  @IsIn(EXTERNAL_KINDS as unknown as string[], { message: `kind must be one of ${EXTERNAL_KINDS.join(', ')}` })
  kind?: ExternalKind;

  @Transform(trimToNull)
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'provider must be text' })
  @MaxLength(200, { message: 'provider must be 200 characters or fewer' })
  provider?: string | null;

  @Transform(trimToNull)
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'url must be a web address starting with http:// or https://' })
  @MaxLength(2000, { message: 'url must be 2000 characters or fewer' })
  @Matches(HTTP_URL, { message: 'url must be a web address starting with http:// or https://' })
  url?: string | null;

  @IsOptional()
  @IsInt({ message: 'minutes must be a whole number' })
  @Min(EXTERNAL_LIMITS.min_minutes_per_item, { message: `minutes must be at least ${EXTERNAL_LIMITS.min_minutes_per_item}` })
  @Max(EXTERNAL_LIMITS.max_minutes_per_item, { message: `minutes must be at most ${EXTERNAL_LIMITS.max_minutes_per_item}` })
  minutes?: number;

  @IsOptional()
  @IsString({ message: 'completed_on must be a date (YYYY-MM-DD)' })
  @Matches(DAY, { message: 'completed_on must be a date (YYYY-MM-DD)' })
  completed_on?: string;

  @Transform(trimToNull)
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'note must be text' })
  @MaxLength(1000, { message: 'note must be 1000 characters or fewer' })
  note?: string | null;
}
