import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';

import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { NotificationsService } from '@/modules/notifications/notifications.service';

import { CommunityReportsRepository } from './community-reports.repository';
import { CommunityRepository } from './community.repository';
import { CommunityService } from './community.service';

/** Where the admin "post reported" notice points. */
export const REPORTS_LINK = '/admin/community?tab=reports';

/**
 * Reporting a community post or reply to the organisation's moderators
 * (0131). A learner may report what they can see, never their own content.
 * One open report per person per target: a repeat answers 200 and writes
 * nothing. Moderators (`moderate_community`) list and resolve; "removed"
 * removes the content through the same path as the moderation delete.
 */
@Injectable()
export class CommunityReportsService {
  constructor(
    private readonly reports: CommunityReportsRepository,
    private readonly community: CommunityRepository,
    private readonly communityService: CommunityService,
    private readonly notifications: NotificationsService,
  ) {}

  private async assertEnabled(scope: OrgScope) {
    if (!(await this.community.communityEnabled(scope))) {
      // The same refusal every other community route gives.
      throw new ForbiddenException('The learning community is turned off for your organization');
    }
  }

  async reportPost(
    scope: OrgScope,
    user: AuthenticatedUser,
    postId: number,
    input: { reason: string; details: string | null },
  ) {
    await this.assertEnabled(scope);
    const post = await this.community.getPost(scope, postId, user.userId);
    if (!post) throw new NotFoundException('Post not found');
    if (Number(post.author_id) === user.userId) {
      throw new BadRequestException('You cannot report your own post');
    }
    const created = await this.reports.createOpen(scope, {
      postId, replyId: null, reporterId: user.userId, reason: input.reason, details: input.details,
    });
    if (created) void this.notifyModerators(scope, user.userId, postId);
    return { reported: true as const };
  }

  async reportReply(
    scope: OrgScope,
    user: AuthenticatedUser,
    replyId: number,
    input: { reason: string; details: string | null },
  ) {
    await this.assertEnabled(scope);
    const reply = await this.community.findVisibleReply(scope, replyId);
    if (!reply) throw new NotFoundException('Reply not found');
    // The post must be one the caller can see, like replying to it.
    if (!(await this.community.getPost(scope, reply.postId, user.userId))) {
      throw new NotFoundException('Reply not found');
    }
    if ((await this.reports.replyAuthor(scope, replyId)) === user.userId) {
      throw new BadRequestException('You cannot report your own reply');
    }
    const created = await this.reports.createOpen(scope, {
      postId: reply.postId, replyId, reporterId: user.userId, reason: input.reason, details: input.details,
    });
    if (created) void this.notifyModerators(scope, user.userId, reply.postId);
    return { reported: true as const };
  }

  /** Every moderator of the organisation, in the bell. Never throws. */
  private async notifyModerators(scope: OrgScope, reporterId: number, postId: number) {
    const admins = await this.notifications.adminsWithPermission(scope.organizationId, 'moderate_community');
    if (admins.length === 0) return;
    await this.notifications.notify({
      userIds: admins,
      organizationId: scope.organizationId,
      type: 'community_post_reported',
      title: 'A community post was reported',
      body: 'Someone reported a post or reply in the Learning Community. Review it and keep it or remove it.',
      link: REPORTS_LINK,
      subjectType: 'community_post',
      subjectId: postId,
      exceptUserId: reporterId,
    });
  }

  async list(scope: OrgScope, status: 'open' | 'resolved') {
    const rows = await this.reports.list(scope, status);
    return {
      reports: rows.map((r) => ({
        id: Number(r.id),
        // The post's public UUID, the id every community URL carries.
        post_id: r.post_public_id ?? null,
        reply_id: r.reply_id === null ? null : Number(r.reply_id),
        reason: r.reason,
        details: r.details ?? null,
        reporter: r.reporter_id === null ? null : { id: Number(r.reporter_id), name: r.reporter_name ?? '' },
        created_at: r.created_at,
        status: r.status,
        action: r.action ?? null,
        resolved_at: r.resolved_at ?? null,
        post_excerpt: r.excerpt ?? '',
        author: r.author_id === null ? null : { id: Number(r.author_id), name: r.author_name ?? '' },
        target_removed: Boolean(r.target_removed),
      })),
    };
  }

  async resolve(scope: OrgScope, admin: AuthenticatedUser, id: number, action: 'kept' | 'removed') {
    const report = await this.reports.find(scope, id);
    if (!report) throw new NotFoundException('Report not found');
    if (report.status !== 'open') {
      throw new BadRequestException('This report is already resolved');
    }
    const target = { postId: Number(report.post_id), replyId: report.reply_id === null ? null : Number(report.reply_id) };
    if (action === 'removed') {
      // The moderation delete (notifies a post's author); content already
      // gone is not an error here, the report is still resolved.
      try {
        if (target.replyId !== null) await this.communityService.adminDeleteReply(scope, admin, target.replyId);
        else await this.communityService.adminDeletePost(scope, admin, target.postId);
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
      }
    }
    const resolved = await this.reports.resolveTarget(scope, target, action, admin.userId);
    return { resolved: true as const, action, reports_resolved: resolved };
  }
}
