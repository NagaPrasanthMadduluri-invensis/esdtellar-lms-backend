import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

import {
  COMMUNITY_BODY_MAX,
  COMMUNITY_GROUP_NAME_MAX,
  COMMUNITY_HASHTAGS_PER_POST_MAX,
  COMMUNITY_TITLE_MAX,
  DESCRIPTION_MAX_LENGTH,
  KUDOS_MESSAGE_MAX,
} from '@/common/content-limits';
import {
  COMMUNITY_REACTIONS,
  type CommunityReaction,
} from '@/common/community-reactions';

export const COMMUNITY_POST_TYPES = [
  'question',
  'achievement',
  'discussion',
] as const;
export type CommunityPostType = (typeof COMMUNITY_POST_TYPES)[number];

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreatePostDto {
  @IsIn(COMMUNITY_POST_TYPES, {
    message: 'type must be question, achievement or discussion',
  })
  type!: CommunityPostType;

  @IsOptional()
  @IsString()
  @MaxLength(COMMUNITY_TITLE_MAX)
  @Transform(trim)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(COMMUNITY_BODY_MAX)
  @Transform(trim)
  body?: string;

  // The learner's own certificate id (from GET /api/learner/certificates), set
  // only for an achievement post. Ownership + org are re-checked in the service.
  @IsOptional()
  @IsInt()
  @IsPositive()
  certificateId?: number;

  // Raw hashtag tokens from the chip input (with or without a leading #). The
  // service normalises, de-duplicates, requires at least one on a non-kudos
  // post, and merges any #tokens typed inline in the title/body.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(COMMUNITY_HASHTAGS_PER_POST_MAX * 2)
  @IsString({ each: true })
  hashtags?: string[];

  // The group this post goes into (its public id from the groups list), or
  // omitted for the main feed. Resolved in the controller; membership + org are
  // re-checked in the service.
  @IsOptional()
  @IsString()
  groupId?: string;
}

export class CreateGroupDto {
  @IsString()
  @MinLength(1, { message: 'a group needs a name' })
  @MaxLength(COMMUNITY_GROUP_NAME_MAX)
  @Transform(trim)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(DESCRIPTION_MAX_LENGTH)
  @Transform(trim)
  description?: string;
}

export class UpdateGroupDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(COMMUNITY_GROUP_NAME_MAX)
  @Transform(trim)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(DESCRIPTION_MAX_LENGTH)
  @Transform(trim)
  description?: string;

  @IsOptional()
  @IsBoolean()
  archived?: boolean;
}

/**
 * A Resource post — something worth keeping, shared with the whole community:
 * a link OR a PDF/image file. Multipart, so `hashtags` arrives as a
 * comma/space-separated STRING (the service splits it) rather than an array,
 * and the file rides alongside as `file`. A resource is main-feed only in v1.
 */
export class CreateResourceDto {
  @IsString()
  @MinLength(1, { message: 'a title is required' })
  @MaxLength(COMMUNITY_TITLE_MAX)
  @Transform(trim)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(COMMUNITY_BODY_MAX)
  @Transform(trim)
  body?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Transform(trim)
  hashtags?: string;

  // A link resource. Validated as http(s) in the service. Omitted for a file.
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  @Transform(trim)
  link?: string;
}

/** Admin-only discussion creation (the Discussion type is admin-curated). */
export class CreateDiscussionDto {
  @IsString()
  @MinLength(1, { message: 'a title is required' })
  @MaxLength(COMMUNITY_TITLE_MAX)
  @Transform(trim)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(COMMUNITY_BODY_MAX)
  @Transform(trim)
  body?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(COMMUNITY_HASHTAGS_PER_POST_MAX * 2)
  @IsString({ each: true })
  hashtags?: string[];

  // Target group (integer id), or omitted for the main feed.
  @IsOptional()
  @IsInt()
  @IsPositive()
  groupId?: number;
}

export class CreateKudosDto {
  // The person being recognised — a learner-portal account in the same org,
  // not the caller. Validated in the service.
  @IsInt()
  @IsPositive()
  recipientUserId!: number;

  @IsString()
  @MinLength(1, { message: 'add a short message with your kudos' })
  @MaxLength(KUDOS_MESSAGE_MAX)
  @Transform(trim)
  message!: string;
}

export class CreateReplyDto {
  @IsString()
  @MinLength(1, { message: 'a reply cannot be empty' })
  @MaxLength(COMMUNITY_BODY_MAX)
  @Transform(trim)
  body!: string;

  // Respond to a reply on the same post (its integer id), e.g. the asker
  // answering a contribution. Same post + one level deep, checked in the
  // service. Omitted for a top-level reply.
  @IsOptional()
  @IsInt()
  @IsPositive()
  parentReplyId?: number;
}

/** Set (or change) the caller's one quick reaction on a post. */
export class SetReactionDto {
  @IsIn(COMMUNITY_REACTIONS, {
    message: `kind must be one of ${COMMUNITY_REACTIONS.join(', ')}`,
  })
  kind!: CommunityReaction;
}

/* ── Reports (0131) ── */

export const COMMUNITY_REPORT_REASONS = ['spam', 'offensive', 'harassment', 'private_info', 'other'] as const;
export type CommunityReportReason = (typeof COMMUNITY_REPORT_REASONS)[number];

/** A learner reports a post or reply. */
export class ReportContentDto {
  @IsIn(COMMUNITY_REPORT_REASONS as unknown as string[], {
    message: `reason must be one of ${COMMUNITY_REPORT_REASONS.join(', ')}`,
  })
  reason!: CommunityReportReason;

  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const t = value.trim();
    return t === '' ? null : t;
  })
  @IsOptional()
  @IsString({ message: 'details must be text' })
  @MaxLength(1000, { message: 'details must be 1000 characters or fewer' })
  details?: string | null;
}

/** Which reports to list. */
export class ListReportsQueryDto {
  @IsOptional()
  @IsIn(['open', 'resolved'], { message: 'status must be open or resolved' })
  status?: 'open' | 'resolved';
}

/** A moderator resolves a report: keep the content, or remove it. */
export class ResolveReportDto {
  @IsIn(['resolved'], { message: 'status must be resolved' })
  status!: 'resolved';

  @IsIn(['kept', 'removed'], { message: 'action must be kept or removed' })
  action!: 'kept' | 'removed';
}
