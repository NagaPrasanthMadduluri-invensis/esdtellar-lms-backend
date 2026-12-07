import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { ActivityService } from '@/modules/activity/activity.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import {
  DEFAULT_SCORING,
  POINT_RULES,
  SCORING_POINTS_MAX,
  SCORING_POINTS_MIN,
  diffScoring,
  type ScoringChange,
  type ScoringValues,
} from '@/modules/leaderboard/points';

import type { CreatePointAdjustmentDto } from './dto/create-point-adjustment.dto';
import type { ListPointAdjustmentsQueryDto } from './dto/list-point-adjustments-query.dto';
import type { UpdateScoringRulesDto } from './dto/update-scoring-rules.dto';
import { LeaderboardService, type CurrentScoring } from './leaderboard.service';
import { ScoringRepository, type AdjustmentRow } from './scoring.repository';

export const SCORING_LOCKED_MESSAGE = 'Scoring rules are locked. Unlock them to edit.';
const MAX_REASON = 200;
/** Bell recipients per insert, well under the 65,535 bind-parameter limit. */
const NOTIFY_CHUNK = 1000;

const pointsWord = (n: number) => `${n} ${n === 1 ? 'point' : 'points'}`;

/** One change as a sentence fragment: "Course completed is now 120 points". */
function describeChange(change: ScoringChange): string {
  if (!change.toEnabled) return `${change.activity} is now off`;
  const points = pointsWord(change.toPoints ?? 0);
  return change.fromEnabled
    ? `${change.activity} is now ${points}`
    : `${change.activity} is now on at ${points}`;
}

/**
 * The bell title for a Save or Reset. The first change is named, the rest are
 * counted; the master switch counts as a change of its own.
 */
export function scoringChangeTitle(
  changed: ScoringChange[],
  gamificationChanged: boolean,
  gamificationEnabled: boolean,
): string {
  const parts = changed.map(describeChange);
  if (gamificationChanged) parts.push(gamificationEnabled ? 'Points are now active' : 'Points are now paused');
  const [first, ...rest] = parts;
  const more = rest.length > 0 ? ` and ${rest.length} more` : '';
  return `Scoring rules updated: ${first}${more}`;
}

/** The `scoring` object every route returns. */
export interface ScoringView {
  version: number | null;
  effectiveFrom: string | null;
  savedBy: { id: number; name: string } | null;
  gamificationEnabled: boolean;
  locked: boolean;
  lockedBy: { id: number; name: string } | null;
  lockedAt: string | null;
  rules: Array<{
    key: string;
    activity: string;
    earnedBy: string;
    note?: string;
    defaultPoints: number | null;
    points: number | null;
    pointsLabel?: string;
    enabled: boolean;
    pointsEditable: boolean;
  }>;
}

export function scoringView(current: CurrentScoring): ScoringView {
  return {
    version: current.version,
    effectiveFrom: current.effectiveFrom,
    savedBy: current.savedBy,
    gamificationEnabled: current.values.gamificationEnabled,
    locked: current.locked,
    lockedBy: current.lockedBy,
    lockedAt: current.lockedAt,
    rules: POINT_RULES.map((rule) => ({
      key: rule.key,
      activity: rule.activity,
      earnedBy: rule.earnedBy,
      ...(rule.note ? { note: rule.note } : {}),
      defaultPoints: rule.defaultPoints,
      points: rule.pointsEditable ? (current.values.points[rule.key] ?? rule.defaultPoints) : null,
      ...(rule.pointsLabel ? { pointsLabel: rule.pointsLabel } : {}),
      // A rule is on unless the saved version switched it off.
      enabled: current.values.enabled[rule.key] !== false,
      pointsEditable: rule.pointsEditable,
    })),
  };
}

const actorOf = (admin: AuthenticatedUser) => ({
  userId: admin.userId,
  firstName: admin.firstName,
  lastName: admin.lastName,
});

/**
 * Editable scoring rules, the lock, and manual point adjustments (0095).
 *
 * Forward-only: a Save writes a NEW version and never touches points already
 * earned; `LeaderboardRepository`/`pointEventsSql` price each event by the
 * version in force when it happened. This service owns the rules around that:
 * the lock, validation, the no-op Save, the notification fan-out, and the
 * floor on a learner's total.
 */
@Injectable()
export class ScoringService {
  constructor(
    private readonly repository: ScoringRepository,
    private readonly leaderboard: LeaderboardService,
    private readonly activity: ActivityService,
    private readonly notifications: NotificationsService,
  ) {}

  async getRules(scope: OrgScope) {
    return { scoring: scoringView(await this.leaderboard.currentScoring(scope)) };
  }

  async saveRules(scope: OrgScope, admin: AuthenticatedUser, dto: UpdateScoringRulesDto) {
    const current = await this.leaderboard.currentScoring(scope);
    if (current.locked) throw new ConflictException(SCORING_LOCKED_MESSAGE);

    const known = new Set(POINT_RULES.map((r) => r.key));
    const unknown = dto.rules.find((r) => !known.has(r.key));
    if (unknown) throw new UnprocessableEntityException(`Unknown scoring rule: ${unknown.key}`);

    const next: ScoringValues = {
      gamificationEnabled: dto.gamificationEnabled,
      points: { ...current.values.points },
      enabled: { ...current.values.enabled },
    };
    for (const input of dto.rules) {
      const rule = POINT_RULES.find((r) => r.key === input.key)!;
      // A path carries its own bonus: its points are never read from here.
      if (rule.pointsEditable && input.points !== undefined && input.points !== null) {
        next.points[rule.key] = input.points;
      }
      next.enabled[rule.key] = input.enabled;
    }

    return this.write(scope, admin, current, next, 'save');
  }

  async resetRules(scope: OrgScope, admin: AuthenticatedUser) {
    const current = await this.leaderboard.currentScoring(scope);
    if (current.locked) throw new ConflictException(SCORING_LOCKED_MESSAGE);
    return this.write(scope, admin, current, DEFAULT_SCORING, 'reset');
  }

  /** Shared by Save and Reset: diff, write a version only on a real change, tell people. */
  private async write(
    scope: OrgScope,
    admin: AuthenticatedUser,
    current: CurrentScoring,
    next: ScoringValues,
    source: 'save' | 'reset',
  ) {
    const changed = diffScoring(current.values, next);
    const gamificationChanged = current.values.gamificationEnabled !== next.gamificationEnabled;

    if (changed.length === 0 && !gamificationChanged) {
      return { scoring: scoringView(current), changed, gamificationChanged };
    }

    const ruleValues = Object.fromEntries(
      Object.entries(next.points).map(([key, value]) => [key, value]),
    );
    const version = await this.repository.insertVersion(scope, {
      ruleValues,
      ruleEnabled: next.enabled,
      gamificationEnabled: next.gamificationEnabled,
      source,
      savedBy: admin.userId,
    });
    if (version === null) {
      throw new ConflictException(
        'The scoring rules were changed by someone else. Reload and try again.',
      );
    }

    const scoring = scoringView(await this.leaderboard.currentScoring(scope));

    const lines = changed.map(describeChange);
    if (gamificationChanged) lines.push(next.gamificationEnabled ? 'Points are now active' : 'Points are now paused');
    void this.activity.record(scope, {
      type: source === 'reset' ? 'scoring_rules_reset' : 'scoring_rules_saved',
      detail: lines.join('; '),
      actor: actorOf(admin),
      subjectType: 'scoring_rules',
      subjectId: version,
    });

    // One query for the recipients, then one bell insert per chunk: a single
    // insert of every learner would pass Postgres' 65,535 bind-parameter limit.
    const userIds = await this.repository.activeLearnerIds(scope);
    const title = scoringChangeTitle(changed, gamificationChanged, next.gamificationEnabled);
    for (let i = 0; i === 0 || i < userIds.length; i += NOTIFY_CHUNK) {
      void this.notifications.notify({
        userIds: userIds.slice(i, i + NOTIFY_CHUNK),
        organizationId: scope.organizationId,
        type: 'scoring_rules_updated',
        title,
        body: lines.join('. '),
        link: '/leaderboard',
        subjectType: 'scoring_rules',
        subjectId: version,
        email: 'never',
      });
    }

    return { scoring, changed, gamificationChanged };
  }

  async lock(scope: OrgScope, admin: AuthenticatedUser) {
    const locked = await this.repository.lock(scope, admin.userId);
    if (!locked) throw new ConflictException('Scoring rules are already locked');
    void this.activity.record(scope, {
      type: 'scoring_rules_locked',
      actor: actorOf(admin),
      subjectType: 'scoring_rules',
    });
    return this.getRules(scope);
  }

  async unlock(scope: OrgScope, admin: AuthenticatedUser) {
    const unlocked = await this.repository.unlock(scope);
    if (!unlocked) throw new ConflictException('Scoring rules are not locked');
    void this.activity.record(scope, {
      type: 'scoring_rules_unlocked',
      actor: actorOf(admin),
      subjectType: 'scoring_rules',
    });
    return this.getRules(scope);
  }

  /* ── Manual adjustments ── */

  async adjust(scope: OrgScope, admin: AuthenticatedUser, dto: CreatePointAdjustmentDto) {
    const reason = dto.reason.trim();
    if (reason.length < 1 || reason.length > MAX_REASON) {
      throw new BadRequestException(`reason must be 1 to ${MAX_REASON} characters`);
    }
    if (dto.mode === 'add') {
      if (dto.points === 0 || Math.abs(dto.points) > 100000) {
        throw new BadRequestException('points must be a non-zero whole number up to 100000 either way');
      }
    } else if (dto.points < 0 || dto.points > 1000000) {
      throw new BadRequestException('points must be between 0 and 1000000');
    }

    const learner = await this.repository.findLearner(scope, dto.userId);
    if (!learner) throw new NotFoundException('Learner not found');
    if (!learner.isActive) throw new UnprocessableEntityException('Learner is not active');

    const result = await this.repository.insertGuarded(scope, {
      userId: learner.id,
      mode: dto.mode,
      value: dto.points,
      reason,
      createdBy: admin.userId,
    });
    this.throwIfRefused(result);
    if (result.kind !== 'ok') throw new ConflictException('Could not record the adjustment');

    const adjustment = await this.repository.findAdjustmentById(scope, result.id);
    const view = this.shapeAdjustment(adjustment!);

    void this.activity.record(scope, {
      type: 'points_adjusted',
      detail: `${view.delta > 0 ? '+' : ''}${view.delta} points for ${learner.name}: ${reason}`,
      actor: actorOf(admin),
      subjectType: 'user',
      subjectId: learner.id,
    });
    // Awards are good news and get a bell; a removal does not.
    if (view.delta > 0) {
      void this.notifications.notify({
        userIds: [learner.id],
        organizationId: scope.organizationId,
        type: 'points_awarded',
        title: `You were awarded ${pointsWord(view.delta)}: ${reason}`,
        link: '/achievements',
        subjectType: 'point_adjustment',
        subjectId: result.id,
        email: 'never',
      });
    }

    return { adjustment: view, total: result.total };
  }

  async undo(scope: OrgScope, admin: AuthenticatedUser, publicId: string) {
    const target = await this.repository.findAdjustmentByPublicId(scope, publicId);
    if (!target) throw new NotFoundException('Adjustment not found');
    if (target.mode === 'undo') {
      throw new UnprocessableEntityException('An undo cannot be undone');
    }
    if (target.reversed) throw new ConflictException('Already undone');

    const result = await this.repository.insertGuarded(scope, {
      userId: Number(target.user_id),
      mode: 'undo',
      value: -Number(target.delta),
      reason: `Undo: ${target.reason}`.slice(0, MAX_REASON),
      createdBy: admin.userId,
      reversesId: Number(target.id),
    });
    this.throwIfRefused(result);
    if (result.kind !== 'ok') throw new ConflictException('Could not undo the adjustment');

    const row = await this.repository.findAdjustmentById(scope, result.id);
    const view = this.shapeAdjustment(row!);

    void this.activity.record(scope, {
      type: 'points_adjustment_undone',
      detail: `Undid ${Number(target.delta) > 0 ? '+' : ''}${target.delta} points for ${view.learnerName}: ${target.reason}`,
      actor: actorOf(admin),
      subjectType: 'user',
      subjectId: Number(target.user_id),
    });

    return { adjustment: view, total: result.total };
  }

  async listAdjustments(scope: OrgScope, query: ListPointAdjustmentsQueryDto) {
    const { rows, total } = await this.repository.listAdjustments(scope, {
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
      userId: query.userId,
    });
    return { adjustments: rows.map((row) => this.shapeAdjustment(row)), total };
  }

  /** Maps the repository's refusal variants to the business-rule 422/409. */
  private throwIfRefused(result: { kind: string }): void {
    if (result.kind === 'belowZero') {
      throw new UnprocessableEntityException("This would take the learner's total below 0");
    }
    if (result.kind === 'sameTotal') {
      throw new UnprocessableEntityException('The learner already has that total');
    }
    if (result.kind === 'alreadyReversed') throw new ConflictException('Already undone');
  }

  private shapeAdjustment(row: AdjustmentRow) {
    const name = (first: string | null, last: string | null) =>
      `${first ?? ''} ${last ?? ''}`.trim();
    return {
      id: row.public_id,
      userId: Number(row.user_id),
      learnerName: name(row.learner_first, row.learner_last),
      delta: Number(row.delta),
      mode: row.mode,
      reason: row.reason,
      createdAt: row.created_at,
      createdBy:
        row.created_by === null
          ? null
          : { id: Number(row.created_by), name: name(row.creator_first, row.creator_last) },
      reversesId: row.reverses_public_id ?? null,
      reversed: row.reversed === true,
    };
  }
}

// Re-exported so the DTO's bounds and the service's are visibly one set.
export { SCORING_POINTS_MAX, SCORING_POINTS_MIN };
