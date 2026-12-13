import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { REPORT_CONTEXT_GROUP_BY, REPORT_CONTEXT_METRICS, REPORT_CONTEXT_SCOPES, REPORT_CONTEXT_WINDOWS } from './assistant-tools';

/** Trim and strip control characters (keeps newlines and tabs). */
const clean = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏⁠﻿]/g, '').trim() : value;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The filters on the Reports or Analytics screen the admin asked from ("Ask
 * about this"). Plain filter values only: no person, no id, no free text.
 * Names are matched against the org's own lists before the planner sees them;
 * anything else is stripped by the global whitelist.
 */
export class AssistantReportContextDto {
  @IsOptional() @IsIn(REPORT_CONTEXT_SCOPES) scope?: string;
  @IsOptional() @IsIn(REPORT_CONTEXT_WINDOWS) window?: string;
  @IsOptional() @IsString() @Matches(ISO_DAY) from?: string;
  @IsOptional() @IsString() @Matches(ISO_DAY) to?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(120, { each: true }) departments?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(120, { each: true }) locations?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(120, { each: true }) levels?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsIn(REPORT_CONTEXT_METRICS, { each: true }) metrics?: string[];
  @IsOptional() @IsIn(REPORT_CONTEXT_GROUP_BY) group_by?: string;
}

/** Where the admin asked from ("Ask about this"). Ids and filters only; the org comes from the token. */
export class AssistantContextDto {
  /** A course id or public id the admin is looking at. Resolved and content-scoped; ignored when not theirs. */
  @IsOptional() @IsString() @MaxLength(64) course_id?: string;
  /** The report or analytics filters on screen. A hint for the planner, fenced as data. */
  @IsOptional() @ValidateNested() @Type(() => AssistantReportContextDto) report?: AssistantReportContextDto;
}

/**
 * POST admin/ai/assistant/messages (v2 docs/ai-tutor/06 §6). Unknown fields
 * are stripped by the global ValidationPipe (whitelist, not forbidden).
 */
export class AskAssistantDto {
  @IsOptional() @IsString() @Matches(/^[0-9a-f-]{36}$/i) conversation_id?: string;
  @Transform(clean) @IsString() @MinLength(1) @MaxLength(1500) message!: string;
  @IsOptional() @ValidateNested() @Type(() => AssistantContextDto) context?: AssistantContextDto;
}
