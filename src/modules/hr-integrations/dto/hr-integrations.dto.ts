import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsObject, IsOptional, IsPositive } from 'class-validator';

import { HR_PROVIDER_IDS } from '../providers';

/**
 * Connect (or update) an HR system. `values` holds the provider's own fields
 * (subdomain, api_key, environment); the service checks them against the
 * provider's definition, because each provider asks for different ones.
 * A blank `api_key` keeps the saved key.
 */
export class ConnectHrDto {
  @IsIn(HR_PROVIDER_IDS, { message: 'Choose BambooHR, Breathe HR or Workable.' })
  provider!: string;

  @IsObject()
  values!: Record<string, string>;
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
