import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';

export const NOTE_MAX = 4000;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** A new note on a lesson. `video_seconds` is where in a video it was taken. */
export class CreateNoteDto {
  @Transform(trim)
  @IsString({ message: 'body is required' })
  @MinLength(1, { message: 'body is required' })
  @MaxLength(NOTE_MAX, { message: `body must be ${NOTE_MAX} characters or fewer` })
  body!: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt({ message: 'video_seconds must be a whole number of seconds' })
  @Min(0, { message: 'video_seconds must be 0 or more' })
  @Max(86_400, { message: 'video_seconds must be at most 86400' })
  video_seconds?: number | null;
}

/** Edit a note's text. */
export class UpdateNoteDto {
  @Transform(trim)
  @IsString({ message: 'body is required' })
  @MinLength(1, { message: 'body is required' })
  @MaxLength(NOTE_MAX, { message: `body must be ${NOTE_MAX} characters or fewer` })
  body!: string;
}
