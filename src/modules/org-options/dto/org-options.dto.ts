import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsInt, IsOptional, IsString, MaxLength, MinLength,
  Validate, ValidateNested, ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class BranchLocationDto {
  @IsString() @MinLength(1, { message: 'a branch location needs a name' })
  @MaxLength(120) @Transform(trim)
  name!: string;

  @IsOptional() @IsString() @MaxLength(4) @Transform(trim)
  country_code?: string | null;

  @IsOptional() @IsString() @MaxLength(80) @Transform(trim)
  country_name?: string | null;

  @IsOptional() @IsString() @MaxLength(80) @Transform(trim)
  state_name?: string | null;
}

/**
 * The whole set, not a diff. See `replaceLocations` for why removal is a
 * deactivation rather than a delete.
 *
 * Capped at 200: a dropdown longer than that is not a dropdown, and the cap
 * is what stops a paste of every city in a country becoming one tenant's
 * branch list.
 */
export class SetLocationsDto {
  @IsArray() @ArrayMaxSize(200, { message: 'at most 200 branch locations' })
  @ValidateNested({ each: true })
  @Type(() => BranchLocationDto)
  locations!: BranchLocationDto[];
}

/** An existing job level carries its `id` (a rename keeps it); a new one has none. */
export interface JobLevelEntry {
  id?: number | null;
  name: string;
}

/**
 * Each entry is a bare name (what the live client and tenant onboarding
 * send) or `{ id?, name }` (what a rename needs, like departments). Checked
 * here rather than with `@ValidateNested`, because the array is mixed.
 */
@ValidatorConstraint({ name: 'jobLevelEntries' })
class JobLevelEntriesConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (!Array.isArray(value)) return false;
    return value.every((v) => {
      if (typeof v === 'string') return v.length <= 120;
      if (!v || typeof v !== 'object') return false;
      const { id, name } = v as { id?: unknown; name?: unknown };
      if (id !== undefined && id !== null && !(Number.isInteger(id) && (id as number) > 0)) return false;
      return typeof name === 'string' && name.length <= 120;
    });
  }

  defaultMessage(): string {
    return 'each job level must be a name, or { id, name }, of at most 120 characters';
  }
}

/** The whole set, in rank order, not a diff, like locations; ids make a rename keep its record. */
export class SetJobLevelsDto {
  @IsArray() @ArrayMaxSize(40, { message: 'at most 40 job levels' })
  @Validate(JobLevelEntriesConstraint)
  job_levels!: (string | JobLevelEntry)[];
}

export class DepartmentEntryDto {
  /** Present for an existing department (a rename keeps it); absent for a new one. */
  @IsOptional() @IsInt()
  id?: number | null;

  @IsString() @MinLength(1, { message: 'a department needs a name' })
  @MaxLength(120) @Transform(trim)
  name!: string;
}

/** The whole set, not a diff, like locations; ids make a rename keep its record. */
export class SetDepartmentsDto {
  @IsArray() @ArrayMaxSize(200, { message: 'at most 200 departments' })
  @ValidateNested({ each: true })
  @Type(() => DepartmentEntryDto)
  departments!: DepartmentEntryDto[];
}
