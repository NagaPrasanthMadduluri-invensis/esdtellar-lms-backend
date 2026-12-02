import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

import { XAPI_OUTCOMES } from '@/common/xapi';

export class CreateXapiConnectionDto {
  @IsString()
  @MinLength(1, { message: 'name is required' })
  @MaxLength(80)
  name!: string;

  /** Hours to record when a statement carries no duration. */
  @IsOptional()
  @IsNumber({}, { message: 'default_hours must be a number' })
  @Min(0)
  @Max(999)
  @Type(() => Number)
  default_hours?: number | null;
}

export class ListXapiStatementsQueryDto {
  @IsOptional()
  @IsIn(XAPI_OUTCOMES as unknown as string[], { message: `outcome must be one of: ${XAPI_OUTCOMES.join(', ')}` })
  outcome?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) connection_id?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}

export class MatchXapiStatementDto {
  @Type(() => Number)
  @IsInt({ message: 'user_id must be an integer' })
  @Min(1)
  user_id!: number;
}
