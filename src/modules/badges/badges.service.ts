import { Injectable, Logger } from '@nestjs/common';

import {
  BADGE_CATALOGUE,
  BADGES,
  isJourneyBadgeKey,
  type BadgeDescriptor,
  type BadgeId,
  type BadgeMetric,
} from '@/common/badges';
import {
  milestonesReached,
  milestoneText,
  STREAK_LOOKBACK_DAYS,
  streakFromDays,
  type MilestoneKind,
} from '@/common/achievements';
import type { OrgScope } from '@/database/org-scope';
import { LeaderboardService } from '@/modules/leaderboard/leaderboard.service';
import { FeedbackService } from '@/modules/feedback/feedback.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';

import { badgeHint, badgeProgress, pickNextBadge } from './badge-hint.util';
import { BadgesRepository } from './badges.repository';

/** Every number a catalogue badge's `metric` can be compared against. */
export type BadgeStatsValues = Record<BadgeMetric, number>;

export interface BadgeListEntry {
  id: string;
  label: string;
  description: string | null;
  tier: string | null;
  icon: string;
  earned: boolean;
  earnedAt: string | null;
}

export interface BadgeListResult {
  badges: BadgeListEntry[];
  next: (BadgeListEntry & { hint: string | null; progress?: ReturnType<typeof badgeProgress> }) | null;
}

@Injectable()
export class BadgesService {
  private readonly logger = new Logger(BadgesService.name);

  constructor(
    private readonly repository: BadgesRepository,
    private readonly leaderboard: LeaderboardService,
    /** Best-effort (§8.4) — `notify` cannot throw. */
    private readonly notifications: NotificationsService,
    /** Counts this learner's session feedback for `feedback_hero` (0032). */
    private readonly feedback: FeedbackService,
  ) {}

  /**
   * Awards a single badge — the shape a per-journey badge (`journey:<id>`)
   * needs, since it is not in the catalogue and its `journeyId` has to be
   * recorded for the label/icon join. Idempotent: `ON CONFLICT DO NOTHING`.
   * Returns whether this call actually awarded it (false on a replay).
   */
  async award(
    scope: OrgScope,
    userId: number,
    badgeKey: string,
    journeyId?: number,
  ): Promise<boolean> {
    return this.repository.award(scope, userId, badgeKey, journeyId ?? null);
  }

  /**
   * Every stat a catalogue badge is measured against, `points` taken from the
   * ONE leaderboard calculation (`LeaderboardService.standings()`,
   * BACKEND_STRUCTURE.md §10.5) rather than re-derived here — a second
   * formula could drift from what the board actually pays. Pass `knownPoints`
   * when the caller already has this learner's standing (achievements() does)
   * to skip the extra bulk query.
   */
  async getStats(
    scope: OrgScope,
    userId: number,
    knownPoints?: number,
  ): Promise<BadgeStatsValues> {
    const [row, points, feedbackCount] = await Promise.all([
      this.repository.getStats(scope, userId),
      knownPoints !== undefined ? Promise.resolve(knownPoints) : this.pointsFor(scope, userId),
      this.feedback.countByUser(userId),
    ]);

    return {
      completedCourses: Number(row.completed_courses),
      completedBeforeDue: Number(row.completed_before_due),
      maxAssessmentScore: Number(row.max_assessment_score),
      // Real since 0032. This was hardcoded to 0 from the derive-on-read
      // code onwards, which made `feedback_hero` unearnable by anybody —
      // a badge in the catalogue that no amount of work could unlock.
      feedbackCount,
      points,
      journeysCompleted: Number(row.journeys_completed),
    };
  }

  private async pointsFor(scope: OrgScope, userId: number): Promise<number> {
    const standings = await this.leaderboard.standings(scope);
    return standings.entries.find((e) => e.id === userId)?.points ?? 0;
  }

  /**
   * Re-evaluates every catalogue badge from the learner's current stats and
   * persists any newly-earned one in ONE set-based insert — never a query per
   * badge. Idempotent by construction (`awardMany`'s `ON CONFLICT DO NOTHING`),
   * so replaying this on every trigger is exactly the point: a badge earned
   * once stays earned even if the underlying data later changes, and a badge
   * not yet earned is granted the moment its threshold is crossed.
   */
  async syncFor(
    scope: OrgScope,
    userId: number,
    knownPoints?: number,
  ): Promise<{ stats: BadgeStatsValues; awarded: BadgeId[] }> {
    const stats = await this.getStats(scope, userId, knownPoints);
    const eligible = BADGE_CATALOGUE.filter((b) => stats[b.metric] >= b.threshold).map(
      (b) => b.id,
    );
    const awarded =
      eligible.length > 0 ? await this.repository.awardMany(scope, userId, eligible) : [];

    /*
     * One notification per NEWLY earned badge.
     *
     * `awardMany` is ON CONFLICT DO NOTHING and returns only the rows it
     * actually inserted, so replaying this on every completion trigger — which
     * is exactly what it is designed for — cannot re-notify. That property is
     * why badges need no dedupe while the rank below does.
     */
    for (const id of awarded as BadgeId[]) {
      void this.notifications.notify({
        userIds: [userId],
        organizationId: scope.organizationId,
        type: 'badge_earned',
        title: `Badge earned: ${BADGES[id as BadgeId]?.label ?? id}`,
        body: BADGES[id as BadgeId]?.description ?? 'Open Achievements to see it.',
        link: '/achievements',
        subjectType: 'badge',
        subjectId: null,
        actorName: 'Edstellar',
      });
    }

    /*
     * Top three only, and once a week at most.
     *
     * Notifying on every rank change would fire on somebody else's activity
     * as well as their own, and a bell that moves when you did nothing is
     * noise. The rank is the `subjectId`, so re-entering 2nd after a week is
     * news again but staying there is not.
     */
    // Set by the standings read below. Points are paused (gamification off)
    // when true: no points figure in a bell and no points milestone. Badges
    // are not points and stay untouched.
    let pointsPaused = false;
    void (async () => {
      try {
        const standings = await this.leaderboard.standings(scope);
        // The rank from the ranking itself. This used to be the person's
        // position in `entries`, which is database order rather than the
        // board's order, so the bell could name a rank the board did not show.
        // An opted-out learner has no public rank (0), and an organization
        // with the leaderboard off gets no rank news at all (0064).
        if (!standings.settings.enabled) return;
        pointsPaused = standings.scoring.paused;
        const rank = standings.ranked.find((e) => e.id === userId)?.rank ?? 0;
        // A new personal-best tier (top 10, top 3, #1) celebrates once ever
        // (2026-12-03). Separate from the weekly top-3 news below.
        if (rank >= 1) await this.announceMilestones(scope, userId, 'rank', milestonesReached('rank', rank));
        if (rank < 1 || rank > 3) return;
        void this.notifications.notifyOnce({
          userIds: [userId],
          organizationId: scope.organizationId,
          type: 'leaderboard_rank',
          title: `You are #${rank} on the leaderboard`,
          body: pointsPaused
            ? 'See where everyone stands.'
            : `${stats.points} points. See where everyone stands.`,
          link: '/leaderboard',
          subjectType: 'leaderboard',
          subjectId: rank,
          actorName: 'Edstellar',
          withinDays: 7,
        });
      } catch {
        // Best-effort (§8.4): a standings read must not break a badge sync,
        // which must not break marking a lesson complete.
      }
    })();

    // Points and learning-streak milestones (2026-12-03): a new rung on
    // either ladder is announced once ever, and celebrated on Home.
    void (async () => {
      try {
        // Read the pause itself: the rank block above runs concurrently and
        // returns early when the board is off, so it cannot be relied on.
        const paused = (await this.leaderboard.currentScoring(scope)).values.gamificationEnabled === false;
        if (!paused) {
          await this.announceMilestones(scope, userId, 'points', milestonesReached('points', stats.points));
        }
        const days = await this.repository.activityDays(scope, userId, STREAK_LOOKBACK_DAYS);
        await this.announceMilestones(scope, userId, 'streak', milestonesReached('streak', streakFromDays(days)));
      } catch (error) {
        this.logger.warn(`Milestones skipped for user=${userId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();

    return { stats, awarded: awarded as BadgeId[] };
  }

  /**
   * Evaluates the milestone ladders from figures a caller already has (Home
   * computes points, streak and rank anyway), so opening Home records the
   * silent baseline at the very first visit and announces anything new.
   * Best-effort (§8.4): never throws into the page.
   */
  async evaluateMilestones(
    scope: OrgScope,
    userId: number,
    figures: { points?: number | null; streak?: number | null; rank?: number | null; pointsPaused?: boolean },
  ): Promise<void> {
    try {
      await Promise.all([
        figures.points != null && !figures.pointsPaused ? this.announceMilestones(scope, userId, 'points', milestonesReached('points', figures.points)) : null,
        figures.streak != null ? this.announceMilestones(scope, userId, 'streak', milestonesReached('streak', figures.streak)) : null,
        figures.rank != null ? this.announceMilestones(scope, userId, 'rank', milestonesReached('rank', figures.rank)) : null,
      ]);
    } catch (error) {
      this.logger.warn(`Milestones skipped for user=${userId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Records a ladder's rungs and notifies only the newly reached ones (common/achievements.ts). */
  private async announceMilestones(scope: OrgScope, userId: number, kind: MilestoneKind, values: number[]) {
    const fresh = await this.repository.recordMilestones(scope, userId, kind, values);
    if (fresh.length === 0) return;
    // Several rungs at once (a big jump): only the highest is news.
    const value = kind === 'rank' ? Math.min(...fresh) : Math.max(...fresh);
    const text = milestoneText(kind, value);
    await this.notifications.notify({
      userIds: [userId],
      organizationId: scope.organizationId,
      type: kind === 'points' ? 'points_milestone' : kind === 'streak' ? 'streak_milestone' : 'leaderboard_best',
      title: text.title,
      body: text.body,
      link: text.link,
      subjectType: 'milestone',
      subjectId: value,
      actorName: 'Edstellar',
    });
  }

  /**
   * Best-effort variant for a completion trigger (§8.4): a badge sync failure
   * must never break marking a lesson complete, submitting an assessment or a
   * SCORM commit.
   */
  async syncForBestEffort(scope: OrgScope, userId: number, knownPoints?: number): Promise<void> {
    try {
      await this.syncFor(scope, userId, knownPoints);
    } catch (error) {
      this.logger.warn(
        `Badge sync skipped for user=${userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Every badge_key this learner already holds, catalogue and per-journey alike. */
  async earnedKeys(scope: OrgScope, userId: number): Promise<Set<string>> {
    const rows = await this.repository.listEarned(scope, userId);
    return new Set(rows.map((r) => r.badge_key));
  }

  /**
   * `GET /learner/badges` — every catalogue badge (earned or not) plus every
   * per-journey badge actually earned, and a hint toward the next unearned
   * catalogue one.
   */
  async listForLearner(scope: OrgScope, userId: number): Promise<BadgeListResult> {
    const { stats } = await this.syncFor(scope, userId);
    const earnedRows = await this.repository.listEarned(scope, userId);
    const earnedByKey = new Map(earnedRows.map((r) => [r.badge_key, r]));

    const catalogueBadges: BadgeListEntry[] = BADGE_CATALOGUE.map((def) => {
      const row = earnedByKey.get(def.id);
      return {
        id: def.id,
        label: def.label,
        description: def.description,
        tier: def.tier,
        icon: def.icon,
        earned: row !== undefined,
        earnedAt: row?.earned_at ?? null,
      };
    });

    const journeyBadges: BadgeListEntry[] = earnedRows
      .filter((r) => isJourneyBadgeKey(r.badge_key))
      .map((r) => ({
        id: r.badge_key,
        label: r.journey_badge_label ?? 'Journey complete',
        description: r.journey_title ? `Completed the ${r.journey_title} journey` : null,
        tier: null,
        icon: r.journey_badge_icon ?? 'award',
        earned: true,
        earnedAt: r.earned_at,
      }));

    const pointsPaused =
      (await this.leaderboard.currentScoring(scope)).values.gamificationEnabled === false;
    // Closest by its own rule, ties to catalogue order (learner audit 2026-12-14).
    const nextDef: BadgeDescriptor | null = pickNextBadge(
      BADGE_CATALOGUE.filter((def) => !earnedByKey.has(def.id)),
      stats as unknown as Record<string, number>,
      { pointsPaused },
    );
    // A points badge's hint would reveal the real total while points are paused.
    const hidePointsHint = nextDef?.metric === 'points' && pointsPaused;
    const next = nextDef
      ? {
          id: nextDef.id,
          label: nextDef.label,
          description: nextDef.description,
          tier: nextDef.tier,
          icon: nextDef.icon,
          earned: false,
          earnedAt: null,
          hint: hidePointsHint ? null : badgeHint(BADGES[nextDef.id], stats[nextDef.metric]),
          progress: hidePointsHint ? null : badgeProgress(BADGES[nextDef.id], stats[nextDef.metric]),
        }
      : null;

    return { badges: [...catalogueBadges, ...journeyBadges], next };
  }
}
