import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** Trim and strip control characters (keeps newlines and tabs). */
const clean = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏⁠﻿]/g, '').trim() : value;

/** Strip every control character (a SCORM bookmark is one line). */
const oneLine = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001F\u007F]/g, '').trim() : value;

export class ActiveLocatorDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) timestamp?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  /**
   * A text lesson's heading anchor. Ours are `sec-<n>-<slug>` (common/lesson-html.ts);
   * the client accepts any `sec-` id of letters, digits, `_` and `-` (no spaces, no
   * scheme), so the same shape is accepted here and simply matches nothing if foreign.
   */
  @IsOptional() @IsString() @MaxLength(164) @Matches(/^sec-[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/) section_id?: string;
  /** The SCORM package's own bookmark (cmi.core.lesson_location / cmi.location), as the runtime saw it. Never shown or sent raw to the model. */
  @IsOptional() @Transform(oneLine) @IsString() @MaxLength(255) scorm_slide?: string;
  /** The launched SCO: an imsmanifest.xml item identifier. */
  @IsOptional() @IsString() @MaxLength(128) @Matches(/^[A-Za-z_][A-Za-z0-9_.:-]*$/) sco_id?: string;
}

/** POST learner/ai/tutor/messages (v2 docs/ai-tutor/03 §2). Unknown fields are rejected globally. */
export class AskTutorDto {
  @IsString() @MaxLength(64) lesson_id!: string;
  @IsString() @MaxLength(64) course_id!: string;
  @IsOptional() @IsIn(['video', 'audio', 'scorm', 'pdf', 'slides', 'article', 'image', 'document', 'link', 'text', 'empty'])
  content_type?: string;
  @IsOptional() @ValidateNested() @Type(() => ActiveLocatorDto) active_locator?: ActiveLocatorDto;
  @IsOptional() @Transform(clean) @IsString() @MaxLength(1000) selected_text?: string;
  @IsIn(['learning', 'graded_assessment']) page_context!: 'learning' | 'graded_assessment';
  @IsOptional() @IsString() @MaxLength(64) assessment_id?: string;
  @IsOptional() @IsString() @Matches(/^[0-9a-f-]{36}$/i) conversation_id?: string;
  @Transform(clean) @IsString() @MinLength(1) @MaxLength(1500) user_message!: string;
}

export class PreviewTurnDto {
  @IsIn(['learner', 'tutor']) role!: 'learner' | 'tutor';
  @Transform(clean) @IsString() @MaxLength(4000) text!: string;
}

/**
 * POST admin/ai/tutor/preview: an admin tries the tutor on a lesson. No
 * conversation is kept server-side, so the page sends its last turns.
 */
export class PreviewTutorDto {
  @IsString() @MaxLength(64) lesson_id!: string;
  @IsOptional() @ValidateNested() @Type(() => ActiveLocatorDto) active_locator?: ActiveLocatorDto;
  @IsOptional() @Transform(clean) @IsString() @MaxLength(1000) selected_text?: string;
  @IsOptional() @IsIn(['learning', 'graded_assessment']) page_context?: 'learning' | 'graded_assessment';
  @IsOptional() @IsArray() @ArrayMaxSize(8) @ValidateNested({ each: true }) @Type(() => PreviewTurnDto) history?: PreviewTurnDto[];
  @Transform(clean) @IsString() @MinLength(1) @MaxLength(1500) user_message!: string;
}
