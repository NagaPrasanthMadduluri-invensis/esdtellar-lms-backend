import { Transform, Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

import { MESSAGE_MAX_LENGTH } from '@/common/edstellar-services';

/** One message in a request conversation. Text only. */
export class PostServiceMessageDto {
  @IsString({ message: 'body must be text' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsNotEmpty({ message: 'body must not be empty' })
  @MaxLength(MESSAGE_MAX_LENGTH, {
    message: `body must be ${MESSAGE_MAX_LENGTH} characters or fewer`,
  })
  body!: string;
}

export class ListServiceMessagesDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}
