import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import { RateLimit } from '@/common/rate-limit/rate-limit';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import { type OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';

import { CommunityReportsService } from './community-reports.service';
import { CommunityService } from './community.service';
import {
  ReportContentDto,
  CreateKudosDto,
  CreatePostDto,
  CreateReplyDto,
  CreateResourceDto,
  SetReactionDto,
} from './dto/community.dto';

/**
 * The learner's Learning Community. Open to the learner audience (participating
 * is not an org-granted capability); the whole module is gated by the org's
 * `community_enabled` flag, checked in the service. `:postId` is the post's
 * public UUID (§10.34); replies are addressed by their integer id.
 */
@Controller('learner/community')
@Roles('learner')
export class LearnerCommunityController {
  constructor(
    private readonly community: CommunityService,
    private readonly publicId: PublicIdService,
    private readonly reports: CommunityReportsService,
  ) {}

  @Get()
  async feed(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Query('type') type?: string,
    @Query('hashtag') hashtag?: string,
    @Query('group') group?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const groupId = group
      ? await this.publicId.resolveIdOrThrow('community_groups', group)
      : undefined;
    return this.community.feed(scope, user, {
      type,
      hashtag,
      groupId,
      cursor,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post()
  async create(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreatePostDto,
  ) {
    const groupId = dto.groupId
      ? await this.publicId.resolveIdOrThrow('community_groups', dto.groupId)
      : undefined;
    return this.community.createPost(scope, user, dto, groupId);
  }

  // ── Static routes, declared BEFORE ':postId' so they are not captured as a
  //    post id (Express matches in registration order). ──

  /** People search for the kudos picker. */
  @Get('people')
  async people(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Query('q') q?: string,
  ) {
    return this.community.searchPeople(scope, user, q);
  }

  /** Hashtag autocomplete. */
  @Get('hashtags')
  async hashtags(@CurrentScope() scope: OrgScope, @Query('q') q?: string) {
    return this.community.hashtagSuggest(scope, q);
  }

  /** Trending hashtags. */
  @Get('hashtags/trending')
  async trending(@CurrentScope() scope: OrgScope) {
    return this.community.hashtagTrending(scope);
  }

  /** Groups the learner can browse and join. */
  @Get('groups')
  async groups(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.community.listGroups(scope, user);
  }

  @Post('groups/:groupId/join')
  @HttpCode(200)
  async joinGroup(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('groupId') groupIdParam: string,
  ) {
    const groupId = await this.publicId.resolveIdOrThrow('community_groups', groupIdParam);
    return this.community.joinGroup(scope, user, groupId);
  }

  @Delete('groups/:groupId/join')
  async leaveGroup(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('groupId') groupIdParam: string,
  ) {
    const groupId = await this.publicId.resolveIdOrThrow('community_groups', groupIdParam);
    return this.community.leaveGroup(scope, user, groupId);
  }

  /** Share a resource — a link or a PDF/image file (multipart). */
  @Post('resources')
  @HttpCode(201)
  @UseInterceptors(FileInterceptor('file'))
  async createResource(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateResourceDto,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.community.createResource(scope, user, dto, file);
  }

  /** Give kudos to a colleague. */
  @Post('kudos')
  @HttpCode(201)
  async giveKudos(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateKudosDto,
  ) {
    return this.community.giveKudos(scope, user, dto);
  }

  /** The caller's own kudos received — count + recent, for My Profile. */
  @Get('kudos/summary')
  async kudosSummary(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.community.kudosSummary(scope, user);
  }

  /** The Kudos leaderboard — most kudos received. */
  @Get('kudos/leaderboard')
  async kudosLeaderboard(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.community.kudosLeaderboard(scope, user);
  }

  @Get(':postId')
  async detail(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
  ) {
    const postId = await this.publicId.resolveIdOrThrow(
      'community_posts',
      postIdParam,
    );
    return this.community.detail(scope, user, postId);
  }

  @Delete(':postId')
  async remove(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
  ) {
    const postId = await this.publicId.resolveIdOrThrow(
      'community_posts',
      postIdParam,
    );
    return this.community.deleteOwnPost(scope, user, postId);
  }

  @Post(':postId/replies')
  @HttpCode(201)
  async reply(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
    @Body() dto: CreateReplyDto,
  ) {
    const postId = await this.publicId.resolveIdOrThrow(
      'community_posts',
      postIdParam,
    );
    return this.community.reply(scope, user, postId, dto);
  }

  /** Set or change the caller's one quick reaction on a post (0073). */
  @Put(':postId/reaction')
  async react(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
    @Body() dto: SetReactionDto,
  ) {
    const postId = await this.publicId.resolveIdOrThrow('community_posts', postIdParam);
    return this.community.react(scope, user, postId, dto.kind);
  }

  @Delete(':postId/reaction')
  async unreact(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
  ) {
    const postId = await this.publicId.resolveIdOrThrow('community_posts', postIdParam);
    return this.community.unreact(scope, user, postId);
  }

  @Post(':postId/like')
  @HttpCode(200)
  async like(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
  ) {
    const postId = await this.publicId.resolveIdOrThrow(
      'community_posts',
      postIdParam,
    );
    return this.community.like(scope, user, postId);
  }

  @Delete(':postId/like')
  async unlike(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
  ) {
    const postId = await this.publicId.resolveIdOrThrow(
      'community_posts',
      postIdParam,
    );
    return this.community.unlike(scope, user, postId);
  }

  @Get(':postId/likes')
  async likes(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
  ) {
    const postId = await this.publicId.resolveIdOrThrow(
      'community_posts',
      postIdParam,
    );
    return this.community.postLikers(scope, user, postId);
  }

  /** Download/open a resource post's file. Streamed after an org-scope check
   *  in the service (a resource is shared with the whole community). */
  @Get(':postId/file')
  @HttpCode(200)
  async file(
    @CurrentScope() scope: OrgScope,
    @Param('postId') postIdParam: string,
    @Res() res: Response,
  ) {
    const postId = await this.publicId.resolveIdOrThrow('community_posts', postIdParam);
    const { stream, fileName, mime } = await this.community.postFile(scope, postId);
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    stream.pipe(res);
  }

  @Delete('replies/:replyId')
  async removeReply(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('replyId', ParseIntPipe) replyId: number,
  ) {
    return this.community.deleteOwnReply(scope, user, replyId);
  }

  /** Set or change the caller's one reaction on a reply (2026-12-09). */
  @Put('replies/:replyId/reaction')
  async reactToReply(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('replyId', ParseIntPipe) replyId: number,
    @Body() dto: SetReactionDto,
  ) {
    return this.community.reactToReply(scope, user, replyId, dto.kind);
  }

  @Delete('replies/:replyId/reaction')
  async unreactToReply(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('replyId', ParseIntPipe) replyId: number,
  ) {
    return this.community.unreactToReply(scope, user, replyId);
  }

  /** Who reacted to a reply: the same list as a post's. */
  @Get('replies/:replyId/likes')
  async replyLikes(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('replyId', ParseIntPipe) replyId: number,
  ) {
    return this.community.replyLikers(scope, user, replyId);
  }

  /** Report a post to the moderators (0131). A repeat is 200 and writes nothing. */
  @Post(':postId/report')
  @HttpCode(200)
  @RateLimit({ name: 'community-report', by: 'user', limit: 30, windowSeconds: 3600,
    message: 'You have sent several reports recently. Wait a moment and try again.' })
  async reportPost(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('postId') postIdParam: string,
    @Body() dto: ReportContentDto,
  ) {
    const postId = await this.publicId.resolveIdOrThrow('community_posts', postIdParam);
    return this.reports.reportPost(scope, user, postId, { reason: dto.reason, details: dto.details ?? null });
  }

  /** Report a reply to the moderators (0131). */
  @Post('replies/:replyId/report')
  @HttpCode(200)
  @RateLimit({ name: 'community-report', by: 'user', limit: 30, windowSeconds: 3600,
    message: 'You have sent several reports recently. Wait a moment and try again.' })
  async reportReply(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('replyId', ParseIntPipe) replyId: number,
    @Body() dto: ReportContentDto,
  ) {
    return this.reports.reportReply(scope, user, replyId, { reason: dto.reason, details: dto.details ?? null });
  }
}
