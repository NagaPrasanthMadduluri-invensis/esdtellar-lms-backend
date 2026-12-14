import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * The preview's multipart fields. All arrive as text; the service reads and
 * checks them (one place for the messages), so here they are only typed.
 */
export class PreviewHistoryImportDto {
  @IsOptional() @IsString() @MaxLength(200) source_name?: string;
  @IsOptional() @IsString() @MaxLength(20) default_hours?: string;
  @IsOptional() @IsString() @MaxLength(10) date_format?: string;
  /** JSON: `{ "<our column key>": "<their header>" }`. */
  @IsOptional() @IsString() @MaxLength(20_000) mapping?: string;
}

export class ListHistoryImportsQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}

export class ListHistoryImportRowsQueryDto {
  @IsOptional() @IsString() outcome?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}
