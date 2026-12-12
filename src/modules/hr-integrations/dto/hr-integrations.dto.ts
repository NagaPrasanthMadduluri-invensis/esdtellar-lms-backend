import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsObject, IsOptional, IsPositive, IsString, MaxLength, MinLength } from 'class-validator';

import { HR_PROVIDER_IDS } from '../providers';

/**
 * Connect (or update) an HR system. `values` holds the provider's own fields
 * (subdomain, api_key, environment); the service checks them against the
 * provider's definition, because each provider asks for different ones.
 * A blank `api_key` keeps the saved key.
 */
export class ConnectHrDto {
  @IsIn(HR_PROVIDER_IDS, { message: 'Choose one of the HR systems listed.' })
  provider!: string;

  @IsObject()
  values!: Record<string, string>;
}

/** Largest export file accepted (characters of JSON or CSV text). */
export const MAX_UPLOAD_CHARS = 4_000_000;

/**
 * An export file from the HR system (owner 2026-12-12): the system's own JSON
 * answer, or a CSV with a header row. Read by the provider's `fromExport` /
 * the CSV reader, then staged exactly like an API read.
 */
export class UploadHrFileDto {
  @IsIn(HR_PROVIDER_IDS, { message: 'Choose one of the HR systems listed.' })
  provider!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  file_name!: string;

  @IsString()
  @MinLength(1, { message: 'The file is empty.' })
  @MaxLength(MAX_UPLOAD_CHARS, { message: 'The file is larger than 4 MB. Export fewer fields or split it.' })
  content!: string;
}

/**
 * The admin's matches. `fields`: LMS field -> HR field path, or null for
 * "Don't import". `values`: per list (department, location, job_level) HR
 * value -> LMS entry id, and per status HR value -> status; null removes a
 * choice. The service validates every key and id (they are open maps).
 */
export class SaveHrMatchesDto {
  @IsOptional()
  @IsObject()
  fields?: Record<string, string | null>;

  @IsOptional()
  @IsObject()
  values?: Record<string, Record<string, number | string | null>>;
}

/** Run the import. Only leavers listed here are deactivated. */
/**
 * Per-person values the admin gives in the review table, keyed by the HR
 * record id (`<provider>:<id>`): { job_role?, department_id?, location_id?,
 * job_level_id? }. Checked in the service (own organization's entries only).
 */
export class PreviewHrImportDto {
  @IsOptional()
  @IsObject()
  overrides?: Record<string, unknown>;
}

export class RunHrImportDto {
  @IsOptional()
  @IsObject()
  overrides?: Record<string, unknown>;

  @IsArray()
  @ArrayMaxSize(10000)
  @IsInt({ each: true })
  @IsPositive({ each: true })
  @Type(() => Number)
  deactivate_user_ids!: number[];
}
