import { Injectable } from '@nestjs/common';

import { streakFromDays } from '@/common/achievements';
import { BADGES, isBadge, isJourneyBadgeKey } from '@/common/badges';
import {
  leaderboardName,
  toNameDisplay,
  type LeaderboardNameDisplay,
} from '@/common/leaderboard-privacy';
import type { OrgScope } from '@/database/org-scope';
import {
  MANUAL_ADJUSTMENT_KEY,
  POINT_RULES,
  resolveRules,
  type ScoringValues,
} from '@/modules/leaderboard/points';
import { thisMonth } from '@/modules/learning-hours/periods';

import {
  LeaderboardRepository,
  type AchievementRow,
  type ScoringStateRow,
} from './leaderboard.repository';

/** The first day of the calendar quarter holding `month` ("YYYY-MM"), as "YYYY-MM-01". */
export function quarterStartOf(month: string): string {
  const [year, mm] = month.split('-').map(Number);
  const first = Math.floor((mm - 1) / 3) * 3 + 1;
  return `${year}-${String(first).padStart(2, '0')}-01`;
}

/** A badge's name and icon: the catalogue's, or a path badge's own. */
export function badgeLabel(
  key: string,
  journeyLabel: string | null,
  journeyIcon: string | null,
): { label: string; icon: string } {
  if (isBadge(key)) return { label: BADGES[key].label, icon: BADGES[key].icon };
  if (isJourneyBadgeKey(key)) return { label: journeyLabel ?? 'Path complete', icon: journeyIcon ?? 'award' };
  return { label: key, icon: 'award' };
}

/** Per-learner figures only the admin board shows. */
export interface AdminLearnerDetails {
  streak: number;
  quarterPoints: number;
  weekGain: { all: number; month: number; quarter: number };
  coursesCompleted: { all: number; month: number; quarter: number };
  badgeList: { key: string; label: string; icon: string; earnedAt: string }[];
}

/** Days of activity read for a streak (the badge milestone check reads the same). */
const STREAK_WINDOW_DAYS = 120;

export interface LeaderboardEntry {
  id: number;
  /** Full name. Admin screens only: an admin already sees the full record. */
  name: string;
  /**
   * The name COLLEAGUES see, per the organization's name display (0064).
   * Every learner-facing surface must use this, never `name`.
   */
  publicName: string;
  /** The learner opted out (0064): kept for their points, left out of ranks. */
  hidden: boolean;
  firstName: string;
  lastName: string;
  dept: string;
  /** Profile picture path (0047), or null — the podium/peers show a photo. */
  avatarUrl: string | null;
  /** When they last earned points; the earlier finisher wins a points tie. */
  lastEarnedAt: string | null;
  points: number;
  monthPoints: number;
  /** Badges earned (user_badges). */
  badges: number;
  /** Distinct assessments passed. */
  passed: number;
  attempts: number;
  avgScore: number | null;
  coursesMonth: number;
  /** Attempts spent per assessment passed. Lower is more efficient. */
  attemptsPerPass: number | null;
  /** Course completion %, the rank basis below the podium (§10.5). */
  completionPct: number;
  rank: number;
  monthRank: number;
}

export interface Recognition {
  learnerOfMonth:
    | { name: string; publicName: string; points: number; badges: number; id: number }
    | null;
  quickLearner:
    | { name: string; publicName: string; coursesThisMonth: number; id: number }
    | null;
  assessmentTopper:
    | {
        name: string;
        publicName: string;
        id: number;
        avgScore: number | null;
        passed: number;
        attempts: number;
        attemptsPerPass: number;
      }
    | null;
}

/** The scoring in force, shaped for the services (rules, lock, who saved). */
export interface CurrentScoring {
  values: ScoringValues;
  /** Null until the organization first saves; the defaults are in force. */
  version: number | null;
  effectiveFrom: string | null;
  savedBy: { id: number; name: string } | null;
  locked: boolean;
  lockedBy: { id: number; name: string } | null;
  lockedAt: string | null;
}

const personOf = (id: number | null, first: string | null, last: string | null) =>
  id === null ? null : { id, name: `${first ?? ''} ${last ?? ''}`.trim() };

/**
 * The rank a learner may be SHOWN (0064): none while the organization has the
 * leaderboard off, or when the learner has opted out. One rule, so the Home
 * card, Achievements and the board cannot disagree about whether a rank exists.
 */
export function publicRank(
  standings: { settings: { enabled: boolean } },
  entry: LeaderboardEntry | null,
): number | null {
  if (!standings.settings.enabled || !entry || entry.hidden || entry.rank < 1) return null;
  return entry.rank;
}

/**
 * The single leaderboard calculation, read by both portals.
 *
 * The two boards used to rank on different things — learners on points, the
 * admin on a 60/40 blend of completion and hours — so a learner could be told
 * they were first while the admin board showed someone else on top. There is
 * one ordering now, and it is the one learners are shown competing on.
 */
@Injectable()
export class LeaderboardService {
  constructor(private readonly repository: LeaderboardRepository) {}

  /**
   * The scoring in force now: the latest saved version merged over the
   * defaults, and the lock. With no version, the defaults (`version: null`).
   */
  async currentScoring(scope: OrgScope): Promise<CurrentScoring> {
    return this.shapeScoring(await this.repository.scoringState(scope));
  }

  private shapeScoring(row: ScoringStateRow): CurrentScoring {
    const stored =
      row.version === null
        ? null
        : {
            ruleValues: row.rule_values,
            ruleEnabled: row.rule_enabled,
            gamificationEnabled: row.gamification_enabled !== false,
          };
    return {
      values: resolveRules(stored),
      version: row.version === null ? null : Number(row.version),
      effectiveFrom: row.effective_from ?? null,
      savedBy: personOf(row.saved_by, row.saved_by_first, row.saved_by_last),
      locked: row.locked === true,
      lockedBy: personOf(row.locked_by, row.locked_by_first, row.locked_by_last),
      lockedAt: row.locked_at ?? null,
    };
  }

  /**
   * What this learner's own point events paid per course and per session, for
   * the course cards' "earned" figure. One query; priced when each event
   * happened, so a later rule change never rewrites a card.
   */
  async earnedByCourse(scope: OrgScope, userId: number) {
    const rows = await this.repository.earnedByCourse(scope, userId);
    const byCourse = new Map<number, number>();
    const bySession = new Map<number, number>();
    for (const row of rows) {
      const points = Number(row.points);
      if (row.session_id !== null) bySession.set(Number(row.session_id), points);
      else if (row.course_id !== null) byCourse.set(Number(row.course_id), points);
    }
    return { byCourse, bySession };
  }

  /**
   * The admin board's extra figures for every learner, keyed by user id: the
   * streak (Home's definition), quarter points, the last 7 days' gain per
   * period, courses completed per period and the earned badges. Three
   * organization-wide queries, never one per learner (§7.1).
   */
  async adminDetails(scope: OrgScope, month: string = thisMonth()): Promise<Map<number, AdminLearnerDetails>> {
    const [extras, days, badges] = await Promise.all([
      this.repository.adminExtras(scope, month, quarterStartOf(month)),
      this.repository.activityDays(scope, STREAK_WINDOW_DAYS),
      this.repository.earnedBadges(scope),
    ]);
    const out = new Map<number, AdminLearnerDetails>();
    const get = (id: number) => {
      let d = out.get(id);
      if (!d) {
        d = {
          streak: 0,
          quarterPoints: 0,
          weekGain: { all: 0, month: 0, quarter: 0 },
          coursesCompleted: { all: 0, month: 0, quarter: 0 },
          badgeList: [],
        };
        out.set(id, d);
      }
      return d;
    };
    for (const r of extras) {
      const d = get(Number(r.user_id));
      d.quarterPoints = Number(r.quarter_points);
      d.weekGain = { all: Number(r.gain_all), month: Number(r.gain_month), quarter: Number(r.gain_quarter) };
      d.coursesCompleted = { all: Number(r.courses_all), month: Number(r.courses_month), quarter: Number(r.courses_quarter) };
    }
    const daysByUser = new Map<number, string[]>();
    for (const r of days) {
      const id = Number(r.user_id);
      const list = daysByUser.get(id) ?? [];
      list.push(String(r.day));
      daysByUser.set(id, list);
    }
    for (const [id, list] of daysByUser) get(id).streak = streakFromDays(list);
    for (const b of badges) {
      get(Number(b.user_id)).badgeList.push({
        key: b.badge_key,
        ...badgeLabel(b.badge_key, b.journey_badge_label, b.journey_badge_icon),
        earnedAt: b.earned_at,
      });
    }
    return out;
  }

  /** The admin's Recent achievements feed: the latest real events, full names. */
  async recentAchievements(scope: OrgScope, limit = 6) {
    const rows: AchievementRow[] = await this.repository.recentAchievements(scope, limit);
    return rows.map((r) => ({
      type: r.type,
      userId: Number(r.user_id),
      name: `${r.first_name} ${r.last_name}`,
      dept: r.department || null,
      avatarUrl: r.avatar_url ?? null,
      title: r.type === 'badge' && r.badge_key ? badgeLabel(r.badge_key, r.title, null).label : (r.title ?? ''),
      at: r.at,
    }));
  }

  async standings(scope: OrgScope, month: string = thisMonth()) {
    const [rows, settingsRow, scoringRow] = await Promise.all([
      this.repository.standings(scope, month),
      this.repository.settings(scope),
      this.repository.scoringState(scope),
    ]);
    const current = this.shapeScoring(scoringRow);
    // Admin totals stay REAL. A learner-facing caller zeroes them when paused.
    const scoring = {
      paused: !current.values.gamificationEnabled,
      locked: current.locked,
      lockedAt: current.lockedAt,
      version: current.version,
      values: current.values,
    };
    const settings: { enabled: boolean; nameDisplay: LeaderboardNameDisplay } = {
      enabled: Number(settingsRow.leaderboard_enabled) === 1,
      nameDisplay: toNameDisplay(settingsRow.leaderboard_name_display),
    };

    const entries: LeaderboardEntry[] = rows.map((row) => {
      const passed = Number(row.passed);
      const attempts = Number(row.attempts);
      const assigned = Number(row.assigned_lessons);
      const completed = Number(row.completed_lessons);
      return {
        id: Number(row.id),
        name: `${row.first_name} ${row.last_name}`,
        publicName: leaderboardName(row.first_name, row.last_name, settings.nameDisplay),
        hidden: Number(row.leaderboard_hidden) === 1,
        firstName: row.first_name,
        lastName: row.last_name,
        dept: row.department || 'Unknown',
        avatarUrl: row.avatar_url ?? null,
        lastEarnedAt: row.last_earned_at ?? null,
        // Summed in SQL from `pointEvents` — never recomputed here.
        points: Number(row.points),
        monthPoints: Number(row.month_points),
        // The learner's EARNED badges (user_badges), not assessments passed:
        // the column said "Badges" and showed 1 to a learner holding 7
        // (learner run 2026-12-03). Passes stay in `passed` for the
        // Assessment Topper card.
        badges: Number(row.badge_count ?? 0),
        passed,
        attempts,
        avgScore: row.avg_score !== null ? Math.round(Number(row.avg_score)) : null,
        coursesMonth: Number(row.courses_month),
        attemptsPerPass: passed > 0 ? attempts / passed : null,
        completionPct: assigned > 0 ? Math.round((completed / assigned) * 100) : 0,
        rank: 0,
        monthRank: 0,
      };
    });

    /**
     * The ranking the owner asked for (§10.5): the TOP THREE stay by points —
     * the podium is still a points race, and the highest points generally sit
     * at full completion anyway — and EVERYONE FROM RANK 4 DOWN is ordered by
     * course completion, so a learner at 27% is never shown below one at 0%.
     * Points then passes break a completion tie.
     */
    // A points tie is broken in favour of whoever EARNED it first — the
    // earlier last-point-event wins; someone with no points sorts last. This is
    // the only sensible tiebreaker when points (and often assessments passed)
    // are equal, so the podium order is deterministic rather than DB-order.
    const earnedFirst = (a: LeaderboardEntry, b: LeaderboardEntry) => {
      if (a.lastEarnedAt === b.lastEarnedAt) return 0;
      if (a.lastEarnedAt === null) return 1;
      if (b.lastEarnedAt === null) return -1;
      return a.lastEarnedAt < b.lastEarnedAt ? -1 : 1;
    };
    /*
     * Ranks are computed over PARTICIPANTS only (0064). An opted-out learner
     * stays in `entries`, because badges read their points from there, but is
     * left out of `ranked`, `byMonth` and the recognition cards, with rank 0.
     * Ranking them and then hiding the row would leave a gap in the numbering
     * that points straight at them.
     */
    // Last resort for a full tie (same points, completion, badges): the user id,
    // so a rank never flips between two reads of the same data (the input
    // order comes from SQL without a unique ORDER BY).
    const byId = (a: LeaderboardEntry, b: LeaderboardEntry) => a.id - b.id;
    const participants = entries.filter((e) => !e.hidden);
    const byPoints = [...participants].sort(
      (a, b) => b.points - a.points || earnedFirst(a, b) || b.badges - a.badges || byId(a, b),
    );
    const topThree = byPoints.slice(0, 3);
    const rest = byPoints
      .slice(3)
      .sort(
        (a, b) =>
          b.completionPct - a.completionPct ||
          b.points - a.points ||
          earnedFirst(a, b) ||
          b.badges - a.badges ||
          byId(a, b),
      );
    const ranked = [...topThree, ...rest];
    ranked.forEach((entry, index) => { entry.rank = index + 1; });

    const byMonth = [...participants].sort(
      (a, b) => b.monthPoints - a.monthPoints || b.badges - a.badges || byId(a, b),
    );
    byMonth.forEach((entry, index) => { entry.monthRank = index + 1; });

    return {
      entries,
      ranked,
      byMonth,
      recognition: this.recognise(participants, byMonth),
      settings,
      scoring,
      hiddenCount: entries.length - participants.length,
    };
  }

  /**
   * One learner's points, itemised, newest first. Read from the same
   * `pointEvents` the standings sum, so the list always adds up to the board.
   * Labels come from `POINT_RULES`, the catalogue the How Points Work tab
   * shows, so a history row and the rule that paid it use the same words.
   */
  async history(scope: OrgScope, userId: number, limit = 20) {
    const label = new Map(POINT_RULES.map((r) => [r.key, r.activity]));
    const rows = await this.repository.history(scope, userId, limit);
    return rows.map((row) => {
      const points = Number(row.points);
      // An admin's manual change is worded by its sign; the detail is the reason.
      const activity =
        row.rule === MANUAL_ADJUSTMENT_KEY
          ? points > 0
            ? 'Awarded by L&D'
            : 'Adjusted by L&D'
          : (label.get(row.rule) ?? row.rule);
      return {
        rule: row.rule,
        activity,
        detail: row.detail,
        earnedAt: row.earned_at,
        points,
      };
    });
  }

  /**
   * The three recognition cards.
   *
   * `assessmentTopper` is deliberately about EFFICIENCY, not raw score: the
   * learner who needed the fewest attempts per assessment passed. Someone who
   * passes four assessments first time (1.0) beats someone who passed the same
   * four after eleven tries (2.75). Ties break toward more assessments passed,
   * then the higher average — so a single lucky first-time pass does not
   * outrank a learner who did it repeatedly.
   */
  private recognise(
    entries: LeaderboardEntry[],
    byMonth: LeaderboardEntry[],
  ): Recognition {
    const monthLeader = byMonth.find((e) => e.monthPoints > 0) ?? null;

    const quickest =
      [...entries]
        .filter((e) => e.coursesMonth > 0)
        .sort((a, b) => b.coursesMonth - a.coursesMonth || b.monthPoints - a.monthPoints)[0] ??
      null;

    const topper =
      [...entries]
        .filter((e) => e.attemptsPerPass !== null)
        .sort(
          (a, b) =>
            (a.attemptsPerPass ?? Infinity) - (b.attemptsPerPass ?? Infinity) ||
            b.passed - a.passed ||
            (b.avgScore ?? 0) - (a.avgScore ?? 0),
        )[0] ?? null;

    return {
      learnerOfMonth: monthLeader
        ? {
            id: monthLeader.id,
            name: monthLeader.name,
            publicName: monthLeader.publicName,
            points: monthLeader.monthPoints,
            badges: monthLeader.badges,
          }
        : null,
      quickLearner: quickest
        ? {
            id: quickest.id,
            name: quickest.name,
            publicName: quickest.publicName,
            coursesThisMonth: quickest.coursesMonth,
          }
        : null,
      assessmentTopper: topper
        ? {
            id: topper.id,
            name: topper.name,
            publicName: topper.publicName,
            avgScore: topper.avgScore,
            passed: topper.passed,
            attempts: topper.attempts,
            attemptsPerPass: Math.round((topper.attemptsPerPass ?? 0) * 100) / 100,
          }
        : null,
    };
  }
}
