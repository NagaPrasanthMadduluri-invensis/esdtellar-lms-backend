import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import {
  DESCRIPTION_MAX_LENGTH,
  DESCRIPTION_TOO_LONG,
} from '@/common/content-limits';
import {
  ASSESSMENT_LINK_TYPES,
  FREE_TEXT_MAX_LENGTH_LIMIT,
  QUESTION_TYPE_KEYS,
} from '@/common/assessment-questions';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

const nullable = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Like `nullable`, but an absent key stays absent (PUT leaves it unchanged). */
const nullableKeepUndefined = ({ value }: { value: unknown }) => {
  if (value === undefined) return undefined;
  return nullable({ value });
};

export class AssessmentDto {
  @IsString()
  @MinLength(1, { message: 'title is required' })
  @Transform(trim)
  title!: string;

  @IsOptional()
  @MaxLength(DESCRIPTION_MAX_LENGTH, { message: DESCRIPTION_TOO_LONG })
  @Transform(nullable)
  description?: string | null;
  @IsOptional() @IsInt() passing_score?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;

  /**
   * Where the assessment sits: the course's final, a module, a lesson, or
   * `none` while it is being written.
   *
   * Stored rather than derived: `course` and `none` both carry neither id and
   * mean opposite things.
   */
  @IsOptional()
  @IsIn(ASSESSMENT_LINK_TYPES, {
    message: `link_type must be one of: ${ASSESSMENT_LINK_TYPES.join(', ')}`,
  })
  link_type?: string;

  /** Required when link_type is 'module'; ignored otherwise. */
  @IsOptional() @IsInt() module_id?: number | null;

  /** Required when link_type is 'lesson'; ignored otherwise. */
  @IsOptional() @IsInt() lesson_id?: number | null;
}

export class OptionDto {
  @IsString()
  @MinLength(1, { message: 'option_text is required' })
  option_text!: string;

  @IsOptional() @IsBoolean() is_correct?: boolean;

  /**
   * Ordering only: this item's place in the right sequence, 1 = first. Send
   * it on every item or on none (the order sent is then the right order).
   * Ignored for the other types.
   */
  @IsOptional() @IsInt() @Min(1) @Max(50) correct_position?: number | null;
}

export class QuestionDto {
  @IsString()
  @MinLength(1, { message: 'question_text is required' })
  @Transform(trim)
  question_text!: string;

  @IsOptional() @IsInt() marks?: number;

  /** One of `QUESTION_TYPES` (`common/assessment-questions.ts`). */
  @IsOptional()
  @IsIn(QUESTION_TYPE_KEYS, {
    message: `question_type must be one of: ${QUESTION_TYPE_KEYS.join(', ')}`,
  })
  question_type?: string;

  /**
   * The answer for the types that do not use options — the expected text for
   * fill-in-the-blank, the JSON pairs for matching. The service decides which
   * of this and `options` is required, because that depends on the type and a
   * DTO cannot express "one or the other depending on a sibling field".
   */
  @IsOptional() @Transform(nullable) correct_answer?: string | null;

  /**
   * Shown to the learner after they submit, never before. Empty clears it;
   * omitted leaves it unchanged on update.
   */
  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: 'explanation must be 1000 characters or fewer' })
  @Transform(nullableKeepUndefined)
  explanation?: string | null;

  /**
   * One picture above the question. Only a path this server issued from the
   * question-image upload is accepted (the service checks the shape). Null
   * clears it; omitted leaves it unchanged on update.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'image_url must be 500 characters or fewer' })
  @Transform(nullableKeepUndefined)
  image_url?: string | null;

  /**
   * Free text only: the grader's reference answer. Optional, shown to the
   * grader and never to a learner before the attempt is graded. Empty clears
   * it; omitted leaves it unchanged on update.
   */
  @IsOptional()
  @IsString()
  @MaxLength(FREE_TEXT_MAX_LENGTH_LIMIT, {
    message: `model_answer must be ${FREE_TEXT_MAX_LENGTH_LIMIT} characters or fewer`,
  })
  @Transform(nullableKeepUndefined)
  model_answer?: string | null;

  /**
   * Free text only: the most characters the learner may type. Omitted keeps
   * the stored cap (2000 on a new question).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(FREE_TEXT_MAX_LENGTH_LIMIT, {
    message: `max_length must be ${FREE_TEXT_MAX_LENGTH_LIMIT} or less`,
  })
  max_length?: number | null;

  /**
   * OPTIONAL at this layer, and required by the service for the
   * options-backed types only. It used to be mandatory with a minimum of two,
   * which is right for multiple choice and impossible for fill-in-the-blank.
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OptionDto)
  options?: OptionDto[];
}

export class MatchingPairDto {
  @IsString() @MaxLength(500) left!: string;
  @IsString() @MaxLength(500) right!: string;
}

/**
 * One answer. Which field carries it depends on the question type:
 * `selected_option_id` for multiple choice and true/false,
 * `selected_option_ids` for multi-select (a single `selected_option_id` is
 * accepted there too and counts as one choice), `answer` for
 * fill-in-the-blank and free text, `pairs` for matching, `ordered_option_ids`
 * for ordering (first item first).
 */
export class AnswerDto {
  @IsInt({ message: 'question_id must be an integer' })
  question_id!: number;

  @IsOptional() @IsInt() selected_option_id?: number | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  selected_option_ids?: number[];

  /**
   * Typed text. The DTO cap is the highest a free-text question can allow;
   * the question's own `max_length` is checked by the service.
   */
  @IsOptional() @IsString() @MaxLength(FREE_TEXT_MAX_LENGTH_LIMIT) answer?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  ordered_option_ids?: number[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => MatchingPairDto)
  pairs?: MatchingPairDto[];
}

export class SubmitAttemptDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AnswerDto)
  answers!: AnswerDto[];
}

/** One free-text answer's grade. */
export class AnswerGradeDto {
  @IsInt({ message: 'question_id must be an integer' })
  question_id!: number;

  /** Right or wrong: a free-text answer scores one question, like every other type. */
  @IsBoolean({ message: 'is_correct must be true or false' })
  is_correct!: boolean;

  /** A note to the learner on this answer. */
  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'feedback must be 2000 characters or fewer' })
  @Transform(nullable)
  feedback?: string | null;
}

/**
 * Grading an attempt waiting in `pending_review`: one grade for every
 * free-text answer in it, and an optional note on the whole attempt.
 */
export class GradeAttemptDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Grade at least one answer.' })
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => AnswerGradeDto)
  answers!: AnswerGradeDto[];

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'feedback must be 2000 characters or fewer' })
  @Transform(nullable)
  feedback?: string | null;
}

/** Filters on the grading queue: an id or a public UUID each. */
export class PendingAttemptsQueryDto {
  @IsOptional() @IsString() @MaxLength(64) assessment_id?: string;
  @IsOptional() @IsString() @MaxLength(64) course_id?: string;
}
