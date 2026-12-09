import {
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { actorLabel } from '@/common/notifications';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { ActivityService } from '@/modules/activity/activity.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';

import { ProgressRangeService } from './progress-range.service';
import {
  ProgressSharesRepository,
  type ProgressShareRow,
} from './progress-shares.repository';
import { longDay } from './range';
import { indiaDayOf } from '@/tz';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Stable machine codes; the client branches on these, never on the message. */
export const SHARE_CODES = {
  notFound: 'SHARE_NOT_FOUND',
  notYourReport: 'SHARE_NOT_YOUR_REPORT',
  stopped: 'SHARE_STOPPED',
  expired: 'SHARE_EXPIRED',
  noManager: 'NO_MANAGER',
} as const;

export type ShareStatus = 'active' | 'stopped' | 'expired';

/**
 * The share as the API returns it. `id` is the public uuid.
 *
 * `expired` wins over the stored `stopped`: a share closed at its own expiry
 * when it was replaced was never stopped by the learner, so it reads as
 * expired, with no `stoppedAt`, exactly like one nobody replaced.
 */
export function shareJson(row: ProgressShareRow) {
  const status: ShareStatus = row.expired
    ? 'expired'
    : row.status === 'stopped'
      ? 'stopped'
      : 'active';
  return {
    id: row.public_id,
    from: row.range_from,
    to: row.range_to,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    status,
    stoppedAt: status === 'stopped' ? row.stopped_at : null,
    // Who it was SENT to. Null only if that person's account is gone.
    manager:
      row.manager_id === null
        ? null
        : { id: Number(row.manager_id), name: row.manager_name ?? '', email: row.manager_email ?? '' },
  };
}

/**
 * Sharing My progress for a date range with a manager (0100).
 *
 * THE LINK GRANTS NOTHING. Every view is checked here, at the moment it is
 * asked for: the viewer must be the learner's CURRENT reporting-line manager
 * (`users.manager_id`, read now, not the person it was sent to) or an admin
 * holding `view_employees`. A manager who has since moved on gets a 403 on
 * a link they were sent.
 *
 * The check order is 404, 403, 410, 200: somebody who may not see the share
 * learns neither whose it is nor its dates, so the 410's name and dates are
 * only told to a viewer who would be allowed to open it. A share whose learner
 * has been deactivated is a 404 too, before the 403, so nothing about a
 * deactivated person is served to anyone.
 */
@Injectable()
export class ProgressSharesService {
  constructor(
    private readonly repository: ProgressSharesRepository,
    private readonly progress: ProgressRangeService,
    /** Best-effort (§8.4): a notice that fails must not undo the share. */
    private readonly notifications: NotificationsService,
    private readonly activity: ActivityService,
  ) {}

  /** The learner's current manager and their own live share, if any. */
  async current(scope: OrgScope, user: AuthenticatedUser) {
    const [manager, share] = await Promise.all([
      this.repository.activeManagerOf(scope, user.userId),
      this.repository.currentFor(scope, user.userId),
    ]);
    return {
      manager: manager ? { id: Number(manager.id), name: manager.name, email: manager.email } : null,
      share: share ? shareJson(share) : null,
    };
  }

  /**
   * Shares a range with the learner's current manager for 30 days. An
   * earlier live share is stopped in the same transaction (one active share
   * per learner), and that is recorded as a stop.
   */
  async create(scope: OrgScope, user: AuthenticatedUser, from: string, to: string) {
    const manager = await this.repository.activeManagerOf(scope, user.userId);
    if (!manager) {
      throw new UnprocessableEntityException({
        message: "You don't have a manager in Spectra yet. Ask your admin to add one.",
        code: SHARE_CODES.noManager,
      });
    }
    const range = this.progress.resolve(from, to);

    const { id, replacedIds } = await this.repository.createReplacing(
      scope,
      user.userId,
      Number(manager.id),
      range.from,
      range.to,
    );
    const row = await this.repository.findById(scope, id);
    if (!row) throw new NotFoundException('Share not found');

    const learnerName = actorLabel(user);
    const dates = `${longDay(range.from)} to ${longDay(range.to)}`;
    void this.activity.record(scope, [
      ...replacedIds.map((replaced) => ({
        type: 'progress_share.stopped' as const,
        detail: 'Replaced by a new share',
        actor: user,
        subjectType: 'progress_share',
        subjectId: replaced,
      })),
      {
        type: 'progress_share.created' as const,
        detail: `Shared progress for ${dates} with ${manager.name}`,
        actor: user,
        subjectType: 'progress_share',
        subjectId: id,
      },
    ]);
    void this.notifications.notify({
      userIds: [Number(manager.id)],
      organizationId: scope.organizationId,
      type: 'progress_shared',
      title: `${learnerName} shared their progress`,
      body: `${learnerName} shared their progress, ${dates}.`,
      link: `/team-learning/shared/${row.public_id}`,
      subjectType: 'progress_share',
      subjectId: id,
      actorName: learnerName,
      exceptUserId: user.userId,
      facts: [
        { label: 'Dates', value: dates },
        { label: 'Open until', value: longDay(indiaDayOf(String(row.expires_at)) ?? String(row.expires_at).slice(0, 10)) },
      ],
    }).catch(() => undefined);

    return { share: shareJson(row) };
  }

  /** Stops the learner's own share at once. Already ended: returned unchanged. */
  async stop(scope: OrgScope, user: AuthenticatedUser, publicId: string) {
    const row = await this.find(scope, publicId);
    if (Number(row.learner_id) !== user.userId) {
      throw new ForbiddenException('Only the learner who shared this can stop it.');
    }
    if (row.status !== 'active' || row.expired) return { share: shareJson(row) };

    const changed = await this.repository.stop(scope, Number(row.id));
    const after = (await this.repository.findById(scope, Number(row.id))) ?? row;
    if (changed) {
      void this.activity.record(scope, {
        type: 'progress_share.stopped',
        detail: 'Stopped sharing progress',
        actor: user,
        subjectType: 'progress_share',
        subjectId: Number(row.id),
      });
    }
    return { share: shareJson(after) };
  }

  /** The manager's (or an admin's) read-only view: 404, then 403, then 410, then 200. */
  async view(scope: OrgScope, viewer: AuthenticatedUser, publicId: string) {
    const row = await this.find(scope, publicId);
    // A deactivated learner's share is gone for every viewer: same 404 as an
    // unknown id, so it does not even confirm the share exists.
    if (Number(row.learner_is_active) !== 1) throw notFound();

    const isManager =
      row.learner_manager_id !== null && Number(row.learner_manager_id) === viewer.userId;
    const isPeopleAdmin =
      viewer.role === 'admin' && (viewer.permissions ?? []).includes('view_employees');
    if (!isManager && !isPeopleAdmin) {
      throw new ForbiddenException({
        message: "Only this learner's manager can open their shared progress.",
        code: SHARE_CODES.notYourReport,
      });
    }

    const json = shareJson(row);
    if (json.status !== 'active') {
      const stopped = json.status === 'stopped';
      throw new GoneException({
        message: stopped
          ? `${row.learner_name} stopped sharing their progress.`
          : 'This shared progress has expired.',
        code: stopped ? SHARE_CODES.stopped : SHARE_CODES.expired,
        share: {
          learner: { name: row.learner_name },
          from: json.from,
          to: json.to,
          expiresAt: json.expiresAt,
          stoppedAt: json.stoppedAt,
        },
      });
    }

    const progress = await this.progress.build(
      scope,
      Number(row.learner_id),
      row.range_from,
      row.range_to,
      'manager',
    );

    // One row per viewer, per share, per India day (lead decision D4).
    const seen = await this.repository
      .viewedToday(scope, Number(row.id), viewer.userId)
      .catch(() => false);
    if (!seen) {
      void this.activity.record(scope, {
        type: 'progress_share.viewed',
        detail: `Viewed ${row.learner_name}'s shared progress`,
        actor: viewer,
        subjectType: 'progress_share',
        subjectId: Number(row.id),
      });
    }

    return {
      share: { ...json, learner: { id: Number(row.learner_id), name: row.learner_name } },
      progress,
    };
  }

  /** A share in this organization, or 404 (a malformed id is simply not found). */
  private async find(scope: OrgScope, publicId: string): Promise<ProgressShareRow> {
    const row = UUID.test(publicId)
      ? await this.repository.findByPublicId(scope, publicId)
      : null;
    if (!row) throw notFound();
    return row;
  }
}

/** The one 404 body: unknown, malformed, another organization's, or deactivated. */
function notFound() {
  return new NotFoundException({
    message: 'This shared progress does not exist.',
    code: SHARE_CODES.notFound,
  });
}
