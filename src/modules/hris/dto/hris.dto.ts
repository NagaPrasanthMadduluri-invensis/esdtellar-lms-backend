import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * Connect an organization to the HRIS Hub. `api_key` may be left out when
 * only the company changes: the saved key is reused. It is never returned.
 */
export class SaveHrisConnectionDto {
  @IsString()
  @Transform(trim)
  @MinLength(1, { message: 'Enter the HRIS Hub company id' })
  @MaxLength(200)
  @Matches(/^[A-Za-z0-9._:-]+$/, { message: 'The company id has letters, numbers, dots, dashes or colons only' })
  hub_company_id!: string;

  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(500)
  api_key?: string;
}
