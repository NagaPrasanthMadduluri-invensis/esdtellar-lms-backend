import { Transform, Type } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';

/** Trim and strip control characters (keeps newlines and tabs). */
const clean = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏⁠﻿]/g, '').trim() : value;

/** Where the admin asked from ("Ask about this" on a course page). Ids only; the org comes from the token. */
export class AssistantContextDto {
  /** A course id or public id the admin is looking at. Resolved and content-scoped; ignored when not theirs. */
  @IsOptional() @IsString() @MaxLength(64) course_id?: string;
}

/** POST admin/ai/assistant/messages (v2 docs/ai-tutor/06 §6). Unknown fields are rejected globally. */
export class AskAssistantDto {
  @IsOptional() @IsString() @Matches(/^[0-9a-f-]{36}$/i) conversation_id?: string;
  @Transform(clean) @IsString() @MinLength(1) @MaxLength(1500) message!: string;
  @IsOptional() @ValidateNested() @Type(() => AssistantContextDto) context?: AssistantContextDto;
}
