import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Query for `GET /admin/services/courses` (type-ahead and the Skill catalogue). */
export class ListCoursesDto {
  /** What the person typed. Reduced to letters and digits in the service. */
  @IsOptional()
  @IsString()
  @MaxLength(100, { message: 'q must be 100 characters or fewer' })
  @Transform(trim)
  q?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120, { message: 'category must be 120 characters or fewer' })
  @Transform(trim)
  category?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}
