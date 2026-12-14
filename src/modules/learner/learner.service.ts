import { indiaDayOf, localDay } from '@/tz';
import { learnedToday, STREAK_LOOKBACK_DAYS, streakFromDays } from '@/common/achievements';
import { courseStage } from '@/common/course-stages';
import { completionBlocker, effectiveCompletionMethod } from '@/common/lesson-completion';
import { headingAnchors } from '@/common/lesson-html';
import { lessonsRequired, normaliseCompletionRule } from '@/common/completion-rule';
import { extensionSummary } from '@/common/due-date-extensions';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { isMandatory } from '@/common/course-taxonomy';
import { BADGE_CATALOGUE, BADGES, type BadgeDescriptor } from '@/common/badges';
import { hashPassword, verifyPassword } from '@/common/crypto/password.util';
import type { OrgScope } from '@/database/org-scope';
import { badgeHint, badgeProgress, pickNextBadge } from '@/modules/badges/badge-hint.util';
import { BadgesService } from '@/modules/badges/badges.service';
import { CertificatesService } from '@/modules/certificates/certificates.service';
import { CompetenciesService } from '@/modules/competencies/competencies.service';
import { LeaderboardService, publicRank } from '@/modules/leaderboard/leaderboard.service';
// The points model itself, not the ranking: the card promises what the board
// pays, so both read one file (see `courseReward`).
import {
  courseReward,
  POINTS_NOTES,
  POINT_RULES,
  type ScoringValues,
  type CourseReward,
} from '@/modules/leaderboard/points';
import {
  EXTERNAL_SOURCE_LABEL,
  LearningHoursService,
  type LabelledPeriod,
} from '@/modules/learning-hours/learning-hours.service';
import { referenceNow } from '@/modules/learning-hours/periods';
// A pure derivation, not a service: "in progress" has to mean the same thing on
// the course card as it does in the calendar, so both read the one function.
import { displayStatus } from '@/modules/sessions/session-status.util';
import { JourneysService } from '@/modules/journeys/journeys.service';
import { actorLabel } from '@/common/notifications';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { SpreadsheetService } from '@/modules/reports/spreadsheet.service';

/*
 * The monthly learning-hours goal is the ORGANISATION's yearly goal divided by
 * 12 (0099, `common/hours-goal.ts`). It used to be a constant 10 here and in
 * learner.constants.ts; each public method below reads it once through
 * `monthlyGoal(scope)` and passes it down, so one request never mixes two
 * goals.
 */

/**
 * THE four bands, and the only place they are decided.
 *
 * Everything that colours a figure by how close it is to its goal reads this
 * — the learner's own meter, every bucket of the period table, and every peer
 * row. They used to be three different vocabularies: the summary said
 * "Almost There", a peer said "Close" at a different threshold, and nothing
 * said what either meant. Three scales on one page is how a learner concludes
 * the page is guessing.
 *
 * The bands are also what the palette hangs off (TASTE §10.1.1): green once
 * the goal is in reach, ochre while it is plausible, red when it is not. The
 * browser maps a LABEL to a colour and never re-derives the band, so there is
 * no second copy free to drift.
 */
export type GoalBand = 'Goal Reached!' | 'Almost There' | 'On Track' | 'Behind';

function goalBand(pct: number): GoalBand {
  if (pct >= 100) return 'Goal Reached!';
  if (pct >= 80) return 'Almost There';
  if (pct >= 50) return 'On Track';
  return 'Behind';
}

/**
 * Where a learner stands against a goal.
 *
 * ONE definition, read by My Progress, the Learning Hours summary, every
 * period bucket and every peer row. They each had their own before, and the
 * moment a threshold moved in one the screens would disagree about whether
 * somebody was "Almost There" — the §10.4 failure in miniature, one number
 * instead of hours.
 *
 * `goal` is a parameter because the period it measures is not always a month:
 * a quarter is worth three of them and a week a fraction of one. What does
 * NOT change per period is the banding, which is the whole point of passing
 * the goal in rather than writing a second function.
 *
 * `goalPct` is CAPPED at 100. A learner who did fifteen hours against a ten
 * hour goal has met it; a bar drawn at 150% just overflows its track.
 */
function goalStatus(
  hours: number,
  goal: number,
): {
  goal: number;
  goalPct: number;
  remaining: number;
  statusLabel: GoalBand;
} {
  const goalPct = goal > 0 ? Math.min(Math.round((hours / goal) * 100), 100) : 0;
  return {
    goal: round1(goal),
    goalPct,
    remaining: Math.max(0, round1(goal - hours)),
    statusLabel: goalBand(goalPct),
  };
}

/**
 * What one bucket of each granularity is worth against the monthly goal.
 *
 * The goal is DEFINED monthly (the organisation's yearly goal / 12), so every other period
 * is derived from it rather than given its own constant — one number to
 * change, and a quarter is always exactly three months of it. The week is the
 * one that cannot be a whole number of months: 12 months over 52 weeks, which
 * is the honest conversion and lands at 2.3h.
 */
const PERIOD_MONTHS: Record<string, number> = {
  weekly: 12 / 52,
  monthly: 1,
  quarterly: 3,
  yearly: 12,
};

/**
 * Attaches the goal, the percentage and the band to every bucket on an axis.
 *
 * THE CURRENT BUCKET'S GOAL IS PRO-RATED to the part of it that has actually
 * happened. A quarter that is nine days old measured against a full quarter's
 * target reads "10% — Behind" on every screen in early January, which is a
 * verdict on the calendar rather than on the learner. Past buckets are
 * measured against the whole thing, because they had the whole thing.
 */
function withGoals(
  rows: { period: string; label: string; total: number }[],
  granularity: keyof typeof PERIOD_MONTHS,
  now: Date,
  monthlyGoal: number,
) {
  const months = PERIOD_MONTHS[granularity] ?? 1;
  const fullGoal = monthlyGoal * months;
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  return rows.map((row) => {
    /* A bucket is CURRENT only when today falls inside it. The axis is
       trimmed to the learner's last activity, so it very often ends in the
       past — treating the last bucket as current would pro-rate a finished
       week down to a few days and excuse a figure that is simply final.
       Measured the wrong way first: a learner whose last activity was in
       June had their June week scored against two days' worth of goal. */
    const isCurrent = todayIso >= row.period && todayIso < periodEnd(row.period, granularity);

    // Never zero: on the first day of a period the goal would be 0 and the
    // percentage undefined. A thirtieth of a period is the floor.
    const elapsed = isCurrent
      ? Math.max(elapsedFraction(row.period, granularity, now), 1 / 30)
      : 1;
    const goal = fullGoal * (isCurrent ? elapsed : 1);
    return { ...row, is_current: isCurrent, ...goalStatus(row.total, goal) };
  });
}

/** The day AFTER the bucket starting at `startIso` ends, as `YYYY-MM-DD`. */
function periodEnd(startIso: string, granularity: keyof typeof PERIOD_MONTHS): string {
  const [y, m, d] = startIso.split('-').map(Number);
  const end = new Date(Date.UTC(y, m - 1, d));
  if (granularity === 'weekly') end.setUTCDate(end.getUTCDate() + 7);
  else if (granularity === 'monthly') end.setUTCMonth(end.getUTCMonth() + 1);
  else if (granularity === 'quarterly') end.setUTCMonth(end.getUTCMonth() + 3);
  else end.setUTCFullYear(end.getUTCFullYear() + 1);
  return end.toISOString().slice(0, 10);
}

/** How much of the bucket starting at `startIso` has already gone by. */
function elapsedFraction(
  startIso: string,
  granularity: keyof typeof PERIOD_MONTHS,
  now: Date,
): number {
  const [y, m, d] = startIso.split('-').map(Number);
  const start = Date.UTC(y, m - 1, d);
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const DAY = 86_400_000;
  const lengthDays =
    granularity === 'weekly'
      ? 7
      : granularity === 'monthly'
        ? new Date(Date.UTC(y, m, 0)).getUTCDate()
        : granularity === 'quarterly'
          ? 91
          : 365;
  const gone = (today - start) / DAY + 1;
  return Math.min(1, Math.max(0, gone / lengthDays));
}

/**
 * Minutes to hours, one decimal, across a whole axis — and the parts ADD UP
 * to the total on screen.
 *
 * A reader can add the three columns of the yearly table and check the total,
 * so the row has to be right in front of them. Rounding four numbers
 * independently breaks that about a third of the time (0.25 + 0.25 + 0.25
 * shows as 0.3 + 0.3 + 0.3 = 0.9 beside a total of 0.8), which looks like a
 * bug in a way a tenth of an hour never is.
 *
 * So `total` is the correctly-rounded true total, and the three parts are
 * apportioned to it by LARGEST REMAINDER: round everything down, then hand
 * the leftover tenths to whichever parts were closest to rounding up. That
 * is the standard fix, it moves at most one part by 0.1, and it keeps each
 * year's total honest rather than drifting with the parts.
 *
 * What it cannot fix: two correctly-rounded years can still sum to 0.1 away
 * from the correctly-rounded all-time figure in the tile above. There is no
 * rounding that makes every subtotal in a table agree with every other; this
 * one picks the arithmetic the reader can actually see.
 */
function periodHours(rows: LabelledPeriod[]) {
  const KINDS = ['course', 'path', 'session', 'external'] as const;
  return rows.map((row) => {
    const total = round1(row.total / 60);
    const exact = {
      course: row.course / 60,
      path: row.path / 60,
      session: row.session / 60,
      // Learning done elsewhere, self-reported (0130).
      external: (row.external ?? 0) / 60,
    };

    const floors = {
      course: Math.floor(exact.course * 10) / 10,
      path: Math.floor(exact.path * 10) / 10,
      session: Math.floor(exact.session * 10) / 10,
      external: Math.floor(exact.external * 10) / 10,
    };
    const parts = { ...floors };

    // Tenths still to hand out, and who has the strongest claim to one.
    let leftover = Math.round((total - (floors.course + floors.path + floors.session + floors.external)) * 10);
    const byRemainder = KINDS
      .map((key) => ({ key, rem: exact[key] - floors[key] }))
      .sort((a, b) => b.rem - a.rem);

    for (const { key } of byRemainder) {
      if (leftover <= 0) break;
      parts[key] = round1(parts[key] + 0.1);
      leftover -= 1;
    }

    return {
      period: row.period,
      label: row.label,
      course: round1(parts.course),
      path: round1(parts.path),
      session: round1(parts.session),
      external: round1(parts.external),
      total,
    };
  });
}

/**
 * The yearly table: each year's hours by kind, against that year's goal.
 *
 * THE CURRENT YEAR'S GOAL IS PRO-RATED to the months that have actually
 * happened. A full-year target compared against three months of activity
 * would print "25% of goal" every January and read as a failure rather than
 * as a year that has barely started — the reference mock sidesteps this by
 * comparing the current year against a MONTH goal, which makes the column
 * mean two different things in two rows of one table. Saying "of the year so
 * far" keeps one meaning and stays honest.
 */
function yearlyHours(rows: LabelledPeriod[], monthlyGoal: number) {
  const now = referenceNow();
  const thisYear = now.getFullYear();
  const monthsSoFar = now.getMonth() + 1;

  return periodHours(rows).map((row) => {
    const year = Number(row.period.slice(0, 4));
    const isCurrent = year === thisYear;
    const months = isCurrent ? monthsSoFar : 12;
    const goal = round1(monthlyGoal * months);
    return {
      ...row,
      year,
      isCurrent,
      goal,
      goalPct: goal > 0 ? Math.round((row.total / goal) * 100) : 0,
    };
  });
}

import type { ChangePasswordDto } from './dto/change-password.dto';
import {
  effectiveWeeklyGoal,
  isAllowedWeeklyGoal,
  monthlyGoalFromYearly,
  orgWeeklyPaceMinutes,
  RECOMMENDED_WEEKLY_GOAL,
  weekBounds,
  weeklyGoalOptions,
  weeklyStreak,
  WORKING_WEEKS_PER_YEAR,
  yearGoalProgress,
  yearlyGoal,
} from '@/common/hours-goal';
import {
  addDays,
  avatarColor,
  contentTypeOf,
  earlyBonusBy,
  finishedEarly,
  formatDate,
  initialsOf,
  lastMonth as previousMonthKey,
  minutesToHours,
  modeOf,
  parseScormDuration,
  parseTimestamp,
  relativeTime,
  round1,
  skillTags,
  thisMonth as currentMonthKey,
  today,
  weeks as monthWeeks,
} from './learner.constants';
import { LearnerRepository } from './learner.repository';
import { cardPoints, cardState, courseProgressPct, courseStatus, courseSummary, lessonsProgressPct, remainingMinutes } from './course-status';
import { OverdueLockService } from '@/modules/due-date-extensions/overdue-lock.service';

/**
 * The badges reached purely by finishing courses, read from the catalogue
 * (`common/badges.ts`) rather than a second copy of their thresholds — a
 * number changed there and not here would advertise a badge that is not
 * actually awarded (`BadgesService.syncFor` is the one place that decides).
 * Point-total badges (high_flyer, learning_champion) are deliberately absent
 * from the course-card nudge: they need the learner's org-wide points, which
 * the courses page does not fetch, and the achievements page already tracks
 * them.
 */
const COURSE_COUNT_MILESTONES = BADGE_CATALOGUE.filter(
  (b) => b.metric === 'completedCourses',
).sort((a, b) => a.threshold - b.threshold);

const toDisplayTier = (tier: BadgeDescriptor['tier']): string | null =>
  tier ? tier.toUpperCase() : null;

/** The advertised reward on a course card: points, plus what they unlock. */
/** What the card mappers need, fetched once per request (never per course). */
interface RewardContext {
  values: ScoringValues;
  byCourse: Map<number, number>;
  bySession: Map<number, number>;
}

interface CourseRewardView extends CourseReward {
  /**
   * The next course-count badge still unearned, with how many completions are
   * left. `coursesToGo === 1` means finishing THIS course earns it.
   */
  unlocksBadge: {
    id: string;
    title: string;
    tier: string | null;
    coursesToGo: number;
  } | null;
  /** Quick Learner, when it is still available AND still reachable in time. */
  onTimeBadge: { id: string; title: string; by: string } | null;
}

@Injectable()
export class LearnerService {
  constructor(
    private readonly repository: LearnerRepository,
    private readonly certificates: CertificatesService,
    private readonly hours: LearningHoursService,
    private readonly leaderboard_: LeaderboardService,
    private readonly badges: BadgesService,
    private readonly journeys: JourneysService,
    /** Best-effort (§8.4) — a nudge that fails must not 500 the button. */
    private readonly notifications: NotificationsService,
    /** Rebuilds the team report as .xlsx — see `teamWorkbook`. */
    private readonly spreadsheets: SpreadsheetService,
    private readonly competencies: CompetenciesService,
    /** Due-date lock (0098): an overdue, unfinished course is read-only. */
    private readonly overdueLock: OverdueLockService,
  ) {}

  /* ─────────────────────────────────────────────
     Shared: points + hours for every learner
  ───────────────────────────────────────────── */

  /**
   * The reward a learner is shown BEFORE they finish — "earn 120 points",
   * "finishing this earns Committed Learner".
   *
   * Returns a mapper rather than a per-row function because two of the three
   * answers depend on the learner's OTHER courses: which course-count badge is
   * next, and whether Quick Learner is already banked. Computing those once
   * over the rows already in hand is what keeps this free of a second query
   * (§7.1) — the alternative was asking the badge logic per card.
   *
   * Every threshold here is read from the same place the award is decided
   * (`common/badges.ts`'s catalogue, via `BadgesService.syncFor`; `courseReward`
   * for the points), because a card that
   * over-promises is worse than a card that says nothing.
   */
  private async rewardContext(scope: OrgScope, userId: number): Promise<RewardContext> {
    const [current, earned] = await Promise.all([
      this.leaderboard_.currentScoring(scope),
      this.leaderboard_.earnedByCourse(scope, userId),
    ]);
    return { values: current.values, ...earned };
  }

  private rewardMapper(
    rows: Awaited<ReturnType<LearnerRepository['assignedCourses']>>,
    ctx: RewardContext,
  ): (row: (typeof rows)[number]) => CourseRewardView {
    // Completed by the ONE definition (course-complete.sql.ts): certificate
    // on or off, under any completion rule.
    const isComplete = (row: (typeof rows)[number]) => row.course_completed_at !== null;
    const completedDay = (row: (typeof rows)[number]) =>
      indiaDayOf(String(row.course_completed_at ?? row.last_activity ?? '')) ?? '';

    const completedCourses = rows.filter(isComplete).length;

    // Exactly the test `achievements()` applies for `completedBeforeDue`, so
    // the card never offers a badge the achievements page already granted.
    const quickLearnerEarned = rows.some(
      (row) =>
        isComplete(row) &&
        finishedEarly(completedDay(row), row.assigned_at, row.due_date),
    );

    // The next course-count threshold still ahead. Any unfinished course is a
    // candidate for being the next one completed, so they all advertise the
    // same badge and the same distance to it — the nearest threshold ABOVE the
    // current count, not only an exact next-course hit, or a learner sitting on
    // one completed course would be told nothing until they reached two.
    const nextMilestone = COURSE_COUNT_MILESTONES.find((b) => b.threshold > completedCourses);
    const now = today();

    return (row) => {
      const complete = isComplete(row);
      const due = earlyBonusBy(row.due_date);
      const isSession = row.session_id !== null;
      const isExternal = row.external_certification_id !== null;

      // "Early" is the Quick Learner test above, per course — the same window
      // `LeaderboardRepository.pointEvents` pays `finished_early` on.
      const earnedEarly =
        complete &&
        finishedEarly(completedDay(row), row.assigned_at, row.due_date);

      // What the learner's own events paid (forward-only), not a re-pricing at
      // today's values. Zero while points are paused, like every other total.
      const earnedActual = !ctx.values.gamificationEnabled
        ? 0
        : isSession
          ? (ctx.bySession.get(Number(row.session_id)) ?? 0)
          : (ctx.byCourse.get(Number(row.course_id)) ?? 0);

      const reward = courseReward({
        isSession,
        isExternal,
        complete,
        assessmentCount: Number(row.assessment_count),
        bestPassedScores: (row.best_passed_scores ?? []).map(Number),
        earnedEarly,
        earlyWinnable: !complete && !isSession && !isExternal && !!due && due >= now,
        earnedActual,
      }, ctx.values);

      return {
        ...reward,
        unlocksBadge:
          complete || !nextMilestone
            ? null
            : {
                id: nextMilestone.id,
                title: nextMilestone.label,
                tier: toDisplayTier(nextMilestone.tier),
                coursesToGo: nextMilestone.threshold - completedCourses,
              },
        // Suppressed for a session training: the learner cannot finish one
        // themselves (§10.7), so dangling a deadline badge in front of them
        // would be asking for something they have no control over. Suppressed
        // once the due date has passed for the same reason — the offer has to
        // still be winnable.
        onTimeBadge:
          complete || quickLearnerEarned || row.session_id !== null || !due || due < now
            ? null
            : { id: 'quick_learner', title: BADGES.quick_learner.label, by: formatDate(due as string) },
      };
    };
  }

  /* ─────────────────────────────────────────────
     GET /learner/courses
  ───────────────────────────────────────────── */

  /**
   * The organisation's learning-hours goal (0099): the yearly figure an admin
   * set (or the default), the monthly figure every screen measures against,
   * and the year it is for.
   */
  async orgGoal(scope: OrgScope): Promise<{
    yearly: number;
    monthly: number;
    year: number;
    is_set: boolean;
    weekly_pace_minutes: number | null;
  }> {
    const stored = await this.repository.yearlyHoursGoal(scope.organizationId);
    return {
      yearly: yearlyGoal(stored),
      monthly: monthlyGoalFromYearly(stored),
      // Whether an admin chose the goal; the 120 h default is never shown as one.
      is_set: orgWeeklyPaceMinutes(stored) !== null,
      weekly_pace_minutes: orgWeeklyPaceMinutes(stored),
      year: referenceNow().getFullYear(),
    };
  }

  /**
   * The weekly goal (0099) and the minutes learned this week, Monday to Sunday,
   * from the same per-week buckets the Learning Hours page draws.
   *
   * Owner, 2026-12-13: when the organisation set a yearly goal, its weekly pace
   * (yearly hours over 46 working weeks) is EVERY learner's minimum. A learner
   * with no goal, or a lower saved one, gets the pace; they may choose more.
   * `goal_minutes` is the goal that applies; `chosen_minutes` what they saved.
   * `streak` is weeks in a row on that goal (one missed week pauses it).
   */
  async weeklyGoal(scope: OrgScope, userId: number) {
    const [chosen, weeks, stored] = await Promise.all([
      this.repository.weeklyGoalMinutes(scope, userId),
      // Imported history (0132) is hours, never weekly-goal progress (lead decision 2026-12-14).
      this.hours.learnerHoursByPeriod(scope, userId, 'week', { excludeImported: true }),
      this.repository.yearlyHoursGoal(scope.organizationId),
    ]);
    const pace = orgWeeklyPaceMinutes(stored);
    const goalMinutes = effectiveWeeklyGoal(chosen, pace);
    const now = referenceNow();
    const { start, end } = weekBounds(now);
    const byWeek = new Map(weeks.map((w) => [w.period, w.total]));
    const minutes = Math.round(byWeek.get(start) ?? 0);
    return {
      goal_minutes: goalMinutes,
      chosen_minutes: chosen,
      // 'organisation': the pace applies (nothing higher chosen); 'learner': their own higher goal; null: no goal.
      goal_source: goalMinutes === null ? null : pace !== null && goalMinutes === pace ? 'organisation' : 'learner',
      minutes_this_week: minutes,
      remaining_minutes: goalMinutes === null ? null : Math.max(0, goalMinutes - minutes),
      pct: goalMinutes ? Math.min(100, Math.round((minutes / goalMinutes) * 100)) : null,
      week_start: start,
      week_end: end,
      options: weeklyGoalOptions(pace),
      org_pace_minutes: pace,
      org_yearly_hours: pace === null ? null : yearlyGoal(stored),
      working_weeks: WORKING_WEEKS_PER_YEAR,
      recommended: pace ?? RECOMMENDED_WEEKLY_GOAL,
      streak: weeklyStreak(byWeek, goalMinutes, now),
    };
  }

  /**
   * This year's learning hours against the organisation's yearly goal,
   * January to December, from the same month buckets the Learning Hours page
   * draws. Null when the organisation set no goal (the default is not shown).
   */
  async yearGoal(scope: OrgScope, userId: number) {
    const [stored, months] = await Promise.all([
      this.repository.yearlyHoursGoal(scope.organizationId),
      this.hours.learnerHoursByPeriod(scope, userId, 'month'),
    ]);
    if (orgWeeklyPaceMinutes(stored) === null) return null;
    const now = referenceNow();
    const prefix = `${now.getFullYear()}-`;
    const minutes = months
      .filter((m) => m.period.startsWith(prefix))
      .reduce((a, m) => a + m.total, 0);
    return yearGoalProgress(yearlyGoal(stored), minutes / 60, now);
  }

  /** Sets (or, with null, clears) the learner's own weekly goal. */
  async setWeeklyGoal(scope: OrgScope, userId: number, minutes: number | null) {
    if (minutes !== null) {
      const pace = orgWeeklyPaceMinutes(
        await this.repository.yearlyHoursGoal(scope.organizationId),
      );
      if (!isAllowedWeeklyGoal(minutes, pace)) {
        const allowed = weeklyGoalOptions(pace);
        throw new BadRequestException(
          `minutes must be one of ${allowed.join(', ')}, or null for ${pace === null ? 'no weekly goal' : 'the organisation pace'}`,
        );
      }
    }
    await this.repository.setWeeklyGoalMinutes(scope, userId, minutes);
    return { weekly_goal: await this.weeklyGoal(scope, userId) };
  }

  /**
   * Today's learning streak and whether today already counts, by the same
   * rule and the same window (STREAK_LOOKBACK_DAYS) as the dashboard, so My progress by date
   * range (0100) shows the figure Home shows.
   */
  async streakNow(scope: OrgScope, userId: number): Promise<{ current: number; learnedToday: boolean }> {
    const rows = await this.repository.activityDates(scope, userId, STREAK_LOOKBACK_DAYS);
    const days = rows.map((d) => String(d.day).slice(0, 10));
    return { current: streakFromDays(days), learnedToday: learnedToday(days) };
  }

  async courses(scope: OrgScope, userId: number) {
    const [allRows, contentRows, rewardCtx, nextRows] = await Promise.all([
      this.repository.assignedCourses(scope, userId),
      this.repository.courseContentTypes(scope, userId),
      this.rewardContext(scope, userId),
      this.repository.nextLessons(scope, userId),
    ]);
    const nextByCourse = new Map(nextRows.map((n) => [Number(n.course_id), n]));
    const todayKey = today();

    /*
     * SESSIONS ARE EXCLUDED FROM MY COURSES — they have their own module.
     *
     * A session still IS a course assignment (§10.7): it owns a companion
     * training course, and that is what credits attendance, hours, the
     * leaderboard and certificates. None of that changes. What changes is
     * only which LIST it appears in, so a learner browsing courses is not
     * shown rows whose progress bar they cannot move themselves.
     *
     * Filtered HERE rather than in `assignedCourses`, deliberately: three
     * other callers share that query — `dashboard`, `progress` and
     * `courseDetail` — and a session is still part of what a learner has been
     * assigned. Narrowing the repository would have silently dropped sessions
     * out of their totals too, which nobody asked for and which would make
     * the dashboard disagree with Learning Hours.
     *
     * Learning hours are untouched by construction: `LearningHoursService`
     * reads `user_lesson_completions` directly (§10.4), never this payload,
     * so a session's minutes keep counting exactly as before.
     */
    const rows = allRows.filter((row) => !row.session_id);

    // What each course actually holds, rather than a hard-coded assumption.
    const typesByCourse = new Map(
      contentRows.map((r) => [
        Number(r.course_id),
        (r.content_types || '').split(',').filter(Boolean),
      ]),
    );

    const rewardOf = this.rewardMapper(rows, rewardCtx);

    const courses = rows.map((row) => {
      const total = Number(row.total_lessons);
      const done = Number(row.completed_lessons);
      // `pct` is the lessons figure the status rules read; `progress` counts the
      // final assessment as one more step (owner, 2026-12-08) and is what shows.
      const pct = lessonsProgressPct(total, done, Number(row.scorm_partial ?? 0));
      const dueDate = this.dueDateFor(row);
      const types = typesByCourse.get(Number(row.course_id)) ?? [];
      const meta = {
        contentType: contentTypeOf(types),
        /*
         * Both of these were hardcoded `null` / `false` under a comment
         * saying neither had a column to come from. That was true when it was
         * written and stopped being true at `0019_course_library.sql`, which
         * added `courses.category` and `courses.is_mandatory` — so the
         * learner card's category caption rendered nothing for every course
         * and its MANDATORY ribbon could never appear, while the admin
         * library showed both. A stale comment is why nobody looked again.
         *
         * `isMandatory` is the DERIVED value, not the stored flag: a
         * Compliance course is mandatory whether or not the box was ticked
         * (§10.12), and the learner has no form that round-trips the column,
         * so the only meaning that reaches them is the derived one.
         */
        category: row.category ?? null,
        isMandatory: isMandatory({
          isMandatory: Number(row.is_mandatory ?? 0),
          category: row.category ?? null,
        }),
      };

      const bestScore = row.best_score !== null ? Number(row.best_score) : null;
      const hasAssessment =
        bestScore !== null || Number(row.assessment_count) > 0;
      const hasPassed =
        row.has_passed !== null ? Number(row.has_passed) === 1 : null;
      // The one rule every learner screen uses (course-status.ts, audit X1).
      const status = courseStatus({ pct, hasAssessment, hasPassed, ...ruleOf(row) });
      const progress =
        status === 'completed'
          ? 100
          : courseProgressPct({ total, done, partial: Number(row.scorm_partial ?? 0), hasAssessment, hasPassed });

      const extension = lockSummaryOf(row);
      const reward = rewardOf(row);
      const nextLesson = nextLessonOf(nextByCourse.get(Number(row.course_id)));
      return {
        enrollmentId: row.enrollment_id,
        // Due-date lock (0098).
        locked: Boolean(row.overdue_locked),
        storedDueDate: row.due_date ? String(row.due_date).slice(0, 10) : null,
        extension,
        // The ONE card state (completed > locked > overdue > assessment_pending
        // > in_progress > not_started), points split into base + bonus, and
        // how the learner came to have the course (owner brief, 2026-12-08).
        state: cardState({ status, locked: Boolean(row.overdue_locked), dueDate, today: todayKey, pct }),
        points: cardPoints(reward, {
          complete: status === 'completed',
          locked: Boolean(row.overdue_locked),
          bonusBy: earlyBonusBy(row.due_date),
          today: todayKey,
        }),
        source: isMandatory({ isMandatory: Number(row.is_mandatory ?? 0), category: row.category ?? null })
          ? 'required'
          : row.self_enrolled
            ? 'self'
            : 'assigned',
        // The one stage tag Home's Do now shows (common/course-stages.ts,
        // owner 2026-12-08): label fixed, message from this course's data.
        stage: courseStage({
          status,
          pct,
          dueDate,
          today: todayKey,
          locked: Boolean(row.overdue_locked),
          extension: { pending: extension.pending, requestsLeft: extension.requestsLeft, pendingSince: row.ext_pending_at ?? null },
          bestScore,
          passingScore: row.passing_score !== null ? Number(row.passing_score) : 60,
          totalMinutes: Number(row.total_minutes),
          remainingMinutes: remainingMinutes(row),
          nextLessonMinutes: nextLesson?.duration_minutes ?? null,
          earnedPoints: reward.earnedPoints ?? null,
        }),
        assignedAt: row.assigned_at,
        assignedFmt: formatDate(row.assigned_at),
        dueDate,
        dueFmt: formatDate(dueDate),
        dueShort: dueDate ? this.shortDate(dueDate) : null,
        status,
        // The day it became complete: its recorded completion (course-
        // complete.sql.ts), else the last lesson or the first pass if that
        // came later. Null until the course is completed.
        completedAt:
          status === 'completed'
            ? (row.course_completed_at ?? completedOn(row.last_activity, row.passed_at))
            : null,
        progressPct: progress,
        // Lessons only: 100 means every lesson is done (the assessment may not be).
        lessonsPct: pct,
        contentType: meta.contentType,
        category: meta.category,
        isMandatory: meta.isMandatory,
        modulesCount: Number(row.modules_count ?? 0),
        // Lesson counts and the next lesson, so Home's Do now card can say
        // "1 module · 1 lesson" and "Resume: <lesson> · from 15:12" from data.
        lessonsCount: total,
        completedLessons: done,
        assessmentCount: Number(row.assessment_count ?? 0),
        nextLesson,
        totalMinutes: Number(row.total_minutes),
        // Declared minutes of the lessons not yet done, so a card can say
        // "25 min left" rather than only a percentage.
        remainingMinutes: remainingMinutes(row),
        // Last day that still pays the "finished early" bonus: the stored
        // (L&D) due date, the rule the points ledger pays on (owner 2026-12-08).
        // Null once the offer is gone: due date passed, completed, locked, a
        // session training or nothing to pay (learner audit 2026-12-14). The
        // same rule as `points.bonusBy`.
        earlyBy: cardPoints(reward, {
          complete: status === 'completed',
          locked: Boolean(row.overdue_locked),
          bonusBy: earlyBonusBy(row.due_date),
          today: todayKey,
        }).bonusBy,
        // What finishing this course is worth, so the card can say so before
        // the learner starts rather than only crediting them afterwards.
        reward,
        bestScore,
        passingScore:
          row.passing_score !== null ? Number(row.passing_score) : 60,
        hasFailed: status === 'failed',
        /*
         * The certificate for this course, or null. The card shows its
         * Certificate button ONLY when this is set — a completed course does
         * not imply one exists: a session training never auto-issues
         * (§10.7), and a revoked certificate is excluded by the query. A
         * button that led to a page not listing this course would be the
         * screen-that-lies failure §10.3.1.2 exists to prevent.
         */
        certificateId:
          row.certificate_id !== null ? Number(row.certificate_id) : null,
        // Public UUID for the certificate deep link (0046); null when none.
        certificatePublicId: row.certificate_public_id ?? null,
        course: {
          id: row.course_id,
          // PUBLIC uuid for the card's link, so My Courses points at
          // /my-courses/<uuid> rather than the sequential id (0046).
          public_id: row.course_public_id ?? null,
          name: row.name,
          description: row.description,
          // The list cards show course art too, so the thumbnail has to reach
          // them — only the detail endpoint used to return it.
          thumbnail_url: row.thumbnail_url,
        },
        // Null for a catalog course. Present when this training IS a live or
        // in-person session, so the card can show when and where it is held
        // instead of a progress bar the learner cannot move themselves.
        session: this.sessionOf(row),
      };
    });

    const completed = courses.filter((c) => c.status === 'completed').length;
    const scores = courses
      .map((c) => c.bestScore)
      .filter((s): s is number => s !== null);

    const nextDeadline =
      courses
        .filter((c) => c.status !== 'completed')
        .sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'))[0] ?? null;

    // The same summary Home and My Progress send, so the three agree.
    const summary = courseSummary(
      [
        ...courses.map((c) => ({ status: c.status, dueDate: c.dueDate })),
        ...allRows.filter((r) => r.session_id).map(() => ({ status: 'assigned' as const, isSession: true })),
      ],
      today(),
    );

    return {
      summary,
      overview: {
        totalAssigned: courses.length,
        inProgress: courses.filter((c) => c.status === 'in-progress').length,
        completed,
        assigned: courses.filter((c) => c.status === 'assigned').length,
        failed: courses.filter((c) => c.status === 'failed').length,
        avgScore: scores.length
          ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
          : null,
        nextDeadline: nextDeadline
          ? {
              short: nextDeadline.dueShort,
              // The raw date too, so the client can format it in the
              // learner's language (specs/i18n.md); `short` stays English.
              date: nextDeadline.dueDate,
              courseName: nextDeadline.course.name,
            }
          : null,
      },
      /* `journeyPct` is GONE with the view that read it. It was the share of
         assigned courses completed, dressed up as a journey percentage on a
         "Learning Journey" tab that numbered an arbitrary list 1..N. A real
         path is an order an admin chose, and it lives in `journeys` with its
         own progress (§10.11). Two things called a journey, one of them not
         one, is how a learner stops believing either. */
      courses,
    };
  }

  /* ─────────────────────────────────────────────
     GET /learner/dashboard
  ───────────────────────────────────────────── */

  async dashboard(scope: OrgScope, userId: number) {
    const [rows, standings, lessonMinutes, scormBuckets, attempts, peers, activityDays, certList, rewardCtx, orgGoal, weekly, yearGoal, nextRows] =
      await Promise.all([
        this.repository.assignedCourses(scope, userId),
        this.leaderboard_.standings(scope),
        this.hours.lessonMinutes(scope, currentMonthKey(), previousMonthKey(), monthWeeks()),
        this.hours.scormMinutes(scope, currentMonthKey(), previousMonthKey(), monthWeeks()),
        this.repository.recentAttempts(scope, userId, 5),
        this.repository.coEnrolledPeers(scope, userId, 6),
        this.repository.activityDates(scope, userId, STREAK_LOOKBACK_DAYS),
        this.certificates.listForLearner(scope, userId),
        this.rewardContext(scope, userId),
        this.orgGoal(scope),
        this.weeklyGoal(scope, userId),
        this.yearGoal(scope, userId),
        this.repository.nextLessons(scope, userId),
      ]);

    const rewardOf = this.rewardMapper(rows, rewardCtx);
    // Home's play buttons open this lesson (public uuid, 0046), not the course page.
    const nextByCourse = new Map(nextRows.map((n) => [Number(n.course_id), n]));

    const enrolled = rows.map((row) => {
      const total = Number(row.total_lessons);
      const done = Number(row.completed_lessons);
      const pct = lessonsProgressPct(total, done, Number(row.scorm_partial ?? 0));
      const bestScore = row.best_score !== null ? Number(row.best_score) : null;
      const hasAssessment = bestScore !== null || Number(row.assessment_count) > 0;
      const hasPassed = row.has_passed !== null ? Number(row.has_passed) === 1 : null;
      const status = courseStatus({ pct, hasAssessment, hasPassed, ...ruleOf(row) });
      // Shown figure: the assessment is one more step (owner, 2026-12-08).
      const progress =
        status === 'completed'
          ? 100
          : courseProgressPct({ total, done, partial: Number(row.scorm_partial ?? 0), hasAssessment, hasPassed });

      return {
        enrollment_id: row.enrollment_id,
        // Due-date lock (0098).
        locked: Boolean(row.overdue_locked),
        stored_due_date: row.due_date ? String(row.due_date).slice(0, 10) : null,
        extension: lockSummaryOf(row),
        assigned_at: row.assigned_at,
        last_activity: row.last_activity ?? null,
        status,
        progress_percentage: progress,
        lessons_percentage: pct,
        due_date: this.dueDateFor(row),
        // Minutes of declared content still to do, for Home's "Do now" total.
        remaining_minutes: remainingMinutes(row),
        session: this.sessionOf(row),
        reward: rewardOf(row),
        // Category + mandatory so the dashboard's spotlight cards can pick a
        // category cover photo and show the Required/Compliance flag.
        category: row.category ?? null,
        is_mandatory: Number(row.is_mandatory) === 1,
        next_lesson: nextLessonOf(nextByCourse.get(Number(row.course_id))),
        course: {
          id: row.course_id,
          // Public uuid so dashboard links point at /my-courses/<uuid> (0046).
          public_id: row.course_public_id ?? null,
          name: row.name,
          description: row.description,
          thumbnail_url: row.thumbnail_url,
          total_lessons: total,
          completed_lessons: done,
        },
      };
    });

    // Points and rank come from the shared leaderboard calculation, so the
    // figure on the dashboard is the same one the leaderboard shows.
    const myStanding = standings.entries.find((e) => e.id === userId) ?? null;
    // Paused gamification shows 0 to the learner; badges still read the real
    // standings (they are not points).
    const pointsPaused = standings.scoring.paused;
    const points = pointsPaused ? 0 : (myStanding?.points ?? 0);
    // A PUBLIC rank exists only while the organization's board is on and the
    // learner takes part in it (0064). Otherwise null, never a made-up number.
    const rank = publicRank(standings, myStanding);

    // Cohort leaderboard podium (Home) — the TOP 3 of the same `ranked`
    // standings the leaderboard page shows, so the two can never disagree,
    // plus the learner's own line for the "You" context when they are not in
    // the top 3. Peers are named by the organization's name display (0064),
    // first name + last initial unless the organization chose full names.
    // Null when the organization has turned the leaderboard off.
    const shortName = (first: string, last: string) =>
      `${first ?? ''}${last ? ` ${last.charAt(0)}.` : ''}`.trim();
    const cohortLeaderboard = standings.settings.enabled
      ? {
          podium: standings.ranked.slice(0, 3).map((e) => ({
            id: e.id,
            name: e.publicName,
            points: pointsPaused ? 0 : e.points,
            rank: e.rank,
            is_you: e.id === userId,
            avatar_url: e.avatarUrl,
          })),
          me: myStanding
            ? {
                rank,
                points,
                name: myStanding.publicName,
                in_top3: rank !== null && rank <= 3,
                // Opted out: their line says so instead of showing a rank.
                hidden: myStanding.hidden,
              }
            : null,
          total: standings.ranked.length,
        }
      : null;

    // "Learning with you" — peers assigned to a course this learner also has.
    const learningWithYou = peers.map((p) => ({
      id: Number(p.id),
      name: shortName(p.first_name, p.last_name),
      course_name: p.course_name,
      avatar_url: p.avatar_url ?? null,
    }));

    // Learning streak: consecutive learning days (India time, owner 2026-12-08)
    // with a completion or an attempt, ending today or yesterday (a streak is
    // not broken until a full day is missed, so it survives a day you have not
    // studied YET). `learnedToday` tells Home which of those it is: "Done for
    // today" or "Learn today to make it N + 1 days". The shared rule in
    // common/achievements.ts, so milestones and the admin board agree.
    const activeDays = activityDays.map((d) => String(d.day).slice(0, 10));
    const streak = streakFromDays(activeDays);
    const studiedToday = learnedToday(activeDays);

    // Certificates the learner holds (non-revoked), newest first — the Home tile.
    const earnedCerts = (Array.isArray(certList) ? certList : [])
      .filter((c) => !c.isRevoked)
      .sort((a, b) => String(b.issuedAt).localeCompare(String(a.issuedAt)));
    const certificatesSummary = {
      count: earnedCerts.length,
      latest: earnedCerts[0]
        ? {
            name: earnedCerts[0].courseName ?? earnedCerts[0].journeyName ?? 'Certificate',
            issued_at: earnedCerts[0].issuedAt,
          }
        : null,
    };

    const pointsThisMonth = pointsPaused ? 0 : (myStanding?.monthPoints ?? 0);

    const minutes = lessonMinutes.find((row) => Number(row.user_id) === userId);
    const scorm = scormBuckets.get(userId);

    const [lessonEvents, assessmentEvents, assignmentEvents] = await Promise.all([
      this.repository.lessonEvents(scope, userId, 3),
      this.repository.assessmentEvents(scope, userId, 3),
      this.repository.assignmentEvents(scope, userId, 3),
    ]);

    const recentActivity = [
      ...lessonEvents.map((e) => ({
        type: 'lesson',
        title: e.title,
        course: e.course_name,
        time: e.event_time,
        time_label: relativeTime(e.event_time),
      })),
      ...assessmentEvents.map((e) => ({
        type: 'assessment',
        title: e.title,
        course: e.course_name,
        time: e.event_time,
        time_label: relativeTime(e.event_time),
        passed: Number(e.is_passed) === 1,
      })),
      ...assignmentEvents.map((e) => ({
        type: 'assignment',
        title: `Assigned: ${e.title}`,
        course: e.title,
        time: e.event_time,
        time_label: relativeTime(e.event_time),
      })),
    ]
      .sort((a, b) => (b.time || '').localeCompare(a.time || ''))
      .slice(0, 8);

    // Courses only, the scope of every count on Home (`homeSummary`): the
    // journey said "7 of 11" beside "5 of 8" because it also listed the
    // sessions (audit X1). Sessions have their own block and page.
    const coursesOnly = enrolled.filter((c) => !c.session);
    const journey = coursesOnly
      .slice()
      .sort((a, b) => (a.assigned_at || '').localeCompare(b.assigned_at || ''))
      .map((c) => ({
        course_id: c.course.id,
        course_public_id: c.course.public_id ?? null,
        name: c.course.name,
        status: c.status,
        progress_percentage: c.progress_percentage,
      }));

    // The REAL earned-badge count, so the dashboard tile agrees with the
    // Achievements page. `myStanding.badges` is "distinct assessments passed"
    // (LeaderboardEntry.badges, §10.5), NOT earned badges — showing it under a
    // "Badges" label is the mismatch this fixes. Counted exactly as Achievements
    // does: the non-journey catalogue, earned by id (BadgesService.earnedKeys
    // holds ids), so the two numbers cannot disagree.
    // Sync first (best-effort, never throws) so a newly-eligible badge is
    // awarded here too — the Achievements page syncs on view, so without this
    // the dashboard could trail it by one. Then count identically.
    await this.badges.syncForBestEffort(scope, userId);
    const earnedBadgeIds = await this.badges.earnedKeys(scope, userId);
    const earnedBadgeCount = BADGE_CATALOGUE.filter(
      (def) => def.metric !== 'journeysCompleted' && earnedBadgeIds.has(def.id),
    ).length;

    // The most recently earned badge, surfaced for the Home celebration strip —
    // but only when it is a FRESH win (last 14 days), so the banner is a prompt,
    // not permanent furniture.
    const RECENT_BADGE_MS = 14 * 24 * 60 * 60 * 1000;
    const badgeList = await this.badges.listForLearner(scope, userId);
    const latestEarned = badgeList.badges
      .filter((b) => b.earned && b.earnedAt)
      .sort((a, b) => (b.earnedAt ?? '').localeCompare(a.earnedAt ?? ''))[0];
    const latestBadge =
      latestEarned?.earnedAt &&
      Date.now() - new Date(latestEarned.earnedAt).getTime() < RECENT_BADGE_MS
        ? { label: latestEarned.label, description: latestEarned.description }
        : null;

    // Assigned/in-progress courses already past their due date — the Home
    // overdue alert. Counted across all enrolments, not just the four shown.
    const nowMs = Date.now();
    const overdueItems = enrolled
      .filter(
        (c) =>
          c.status !== 'completed' &&
          c.due_date &&
          new Date(c.due_date).getTime() < nowMs,
      )
      .map((c) => ({
        course_id: c.course.id,
        course_public_id: c.course.public_id ?? null,
        name: c.course.name,
      }));

    const homeSummary = courseSummary(
      enrolled.map((c) => ({ status: c.status, dueDate: c.due_date, isSession: !!c.session })),
      today(),
    );

    // Milestones from the figures already on this page (2026-12-03): the
    // first visit records the silent baseline, later ones announce new rungs
    // before Home asks for its celebrations.
    await this.badges.evaluateMilestones(scope, userId, { points, streak, rank, pointsPaused });

    return {
      enrolled_courses: enrolled,
      latest_badge: latestBadge,
      overdue_items: overdueItems,
      // One summary for Home, My Courses and My Progress (course-status.ts).
      // Sessions are counted apart, so "assigned courses" is the same number
      // My Courses lists.
      summary: homeSummary,
      stats: {
        assigned_courses: homeSummary.courses,
        in_progress_courses: homeSummary.inProgress,
        completed_courses: homeSummary.completed,
        failed_courses: homeSummary.failed,
        yet_to_start: homeSummary.notStarted,
        sessions: homeSummary.sessions,
        completion_rate: homeSummary.completionRate,
        hours_this_month: minutesToHours(Number(minutes?.this_month ?? 0)),
        hours_goal: orgGoal.monthly,
        // The organisation's goal for the year (0099); hours_goal is it / 12.
        yearly_hours_goal: orgGoal.yearly,
        goal_year: orgGoal.year,
        hours_all_time: minutesToHours(
          Number(minutes?.all_time ?? 0) + (scorm?.all ?? 0),
        ),
        completed_assessments: myStanding?.badges ?? 0,
      },
      // The learner's own weekly goal and this week's minutes (0099).
      weekly_goal: weekly,
      // This year against the organisation's yearly goal; null when unset.
      year_goal: yearGoal,
      points,
      points_paused: pointsPaused,
      rank,
      // Out of the people actually ranked (0064), the same as Achievements.
      rank_of: standings.ranked.length,
      badges: earnedBadgeCount,
      cohort_leaderboard: cohortLeaderboard,
      learning_with_you: learningWithYou,
      streak,
      // Whether today (India time) already has a completed lesson or an attempt.
      learned_today: studiedToday,
      certificates: certificatesSummary,
      points_this_month: pointsThisMonth,
      skill_tags: skillTags(enrolled.map((c) => c.course.name)).slice(0, 5),
      // Prefer the course most recently worked on; if nothing is in progress,
      // fall back to the next assigned course to start (earliest due) rather
      // than an empty "no course in progress" box. Same object shape either
      // way, so the card renders a 0%-progress course the learner can open.
      continue_learning:
        enrolled
          .filter((c) => c.status === 'in-progress')
          .sort((a, b) =>
            (b.last_activity || '').localeCompare(a.last_activity || ''),
          )[0] ??
        enrolled
          .filter((c) => c.status !== 'in-progress' && c.status !== 'completed')
          .sort((a, b) => (a.due_date || '').localeCompare(b.due_date || ''))[0] ??
        null,
      journey: {
        courses: journey,
        completed: journey.filter((c) => c.status === 'completed').length,
        total: journey.length,
      },
      upcoming_deadlines: coursesOnly
        .filter((c) => c.status !== 'completed')
        .sort((a, b) => (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999'))
        .slice(0, 4)
        .map((c) => ({
          course_id: c.course.id,
          course_public_id: c.course.public_id ?? null,
          name: c.course.name,
          due_date: c.due_date,
          status: c.status,
          // So the Upcoming spotlight cards render a cover photo + progress.
          thumbnail_url: c.course.thumbnail_url ?? null,
          category: c.category ?? null,
          progress_percentage: c.progress_percentage,
        })),
      recent_activity: recentActivity,
      recentAttempts: attempts,
    };
  }

  /* ─────────────────────────────────────────────
     GET /learner/courses/:courseId
  ───────────────────────────────────────────── */

  async courseDetail(scope: OrgScope, userId: number, courseId: number) {
    const assignment = await this.repository.findAssignment(scope, userId, courseId);
    if (!assignment) {
      // 404, not 403. A 403 distinguishes "exists in another org but is not
      // yours" from "does not exist", which is exactly the existence oracle
      // §4.4 forbids — and the sibling lesson() path already returns 404.
      throw new NotFoundException('Course not found');
    }

    const course = await this.repository.findActiveCourse(courseId);
    if (!course) throw new NotFoundException('Course not found');

    const [modules, lessons, assessments, latestAttempts, assignedRows, pathLock, rewardCtx, dueLock] =
      await Promise.all([
        this.repository.activeModules(courseId),
        this.repository.lessonsWithStatus(courseId, userId),
        this.repository.courseAssessments(courseId, userId),
        this.repository.latestAttemptsForCourse(courseId, userId),
        // Every assignment, not just this one: the badge nudge depends on how
        // many courses the learner has already finished, and the card on My
        // Courses is built from these same rows — reading them here is what
        // stops the two pages quoting different rewards for one course. It
        // runs alongside the others, so it costs no extra wait (§7.5).
        this.repository.assignedCourses(scope, userId),
        // A learning-path step whose earlier courses are unfinished: the
        // page says so instead of offering a Start that 403s (2026-12-03).
        this.journeys.courseBlocker(scope, userId, courseId),
        this.rewardContext(scope, userId),
        // Due-date lock (0098): reads stay 200, the page shows the lock.
        this.overdueLock.detailFor(scope, userId, courseId),
      ]);

    const byModule = new Map<number, typeof lessons>();
    for (const lesson of lessons) {
      const key = Number(lesson.module_id);
      const list = byModule.get(key);
      if (list) list.push(lesson);
      else byModule.set(key, [lesson]);
    }

    let totalLessons = 0;
    let completedLessons = 0;
    // Sequential unlock: a module opens only once the previous one is finished,
    // and within a module each lesson opens once the previous is completed.
    let prevModuleComplete = true;

    const shapedModules = modules.map((module) => {
      const moduleLessons = byModule.get(Number(module.id)) ?? [];
      const locked = !prevModuleComplete;

      const withLocks = moduleLessons.map((lesson, index) => ({
        ...lesson,
        is_locked: locked
          ? true
          : index === 0
            ? false
            : moduleLessons[index - 1].progress_status !== 'completed',
      }));

      const completedCount = withLocks.filter(
        (l) => l.progress_status === 'completed',
      ).length;

      totalLessons += withLocks.length;
      completedLessons += completedCount;
      prevModuleComplete = !locked && completedCount === withLocks.length;

      return {
        ...module,
        lessons: withLocks,
        total_count: withLocks.length,
        completed_count: completedCount,
      };
    });

    const latestByAssessment = new Map(
      latestAttempts.map((a) => [
        Number(a.assessment_id),
        {
          percentage: a.percentage,
          is_passed: a.is_passed,
          submitted_at: a.submitted_at,
        },
      ]),
    );

    // Partial SCORM progress, so the detail's bar matches the My Courses card
    // (both count a started-but-unfinished SCORM lesson, §0048).
    const scormPartial = await this.repository.scormPartialForCourse(
      scope,
      userId,
      courseId,
    );
    const lessonsPct = lessonsProgressPct(totalLessons, completedLessons, scormPartial);

    const thisRow =
      assignedRows.find((r) => Number(r.course_id) === courseId) ?? null;

    // The shown figure counts the final assessment as one more step (owner,
    // 2026-12-08), the same rule as the My Courses card and Home.
    const hasAssessment =
      assessments.length > 0 ||
      (thisRow ? thisRow.best_score !== null || Number(thisRow.assessment_count ?? 0) > 0 : false);
    const hasPassed =
      thisRow && thisRow.has_passed !== null && thisRow.has_passed !== undefined
        ? Number(thisRow.has_passed) === 1
        : null;
    const progressPct = courseProgressPct({
      total: totalLessons,
      done: completedLessons,
      partial: scormPartial,
      hasAssessment,
      hasPassed,
    });

    /*
     * Complete by the one definition (course-complete.sql.ts): a recorded
     * completion, else — with no rule — the shown figure reaching 100 as
     * before. A course with a rule and no recorded completion is not
     * complete, even at 100%.
     */
    const ruleFacts = thisRow ? ruleOf(thisRow) : { hasRule: false, completionRecorded: false };
    const courseIsComplete =
      ruleFacts.completionRecorded || (!ruleFacts.hasRule && progressPct === 100);
    const courseRule = (() => {
      try {
        return normaliseCompletionRule((course as { completion_rule?: unknown }).completion_rule ?? null);
      } catch {
        return null;
      }
    })();

    // The course's real skill tags (not its free-text Tags), each marked
    // earned when the learner already holds it at that level.
    const [skills, courseResources] = await Promise.all([
      this.competencies.courseSkillsFor(scope, courseId, userId),
      this.repository.courseResources(courseId),
    ]);

    return {
      course: {
        ...(course as Record<string, unknown>),
        modules_count: modules.length,
        lessons_count: totalLessons,
      },
      enrollment: {
        locked: dueLock.locked,
        stored_due_date: dueLock.storedDueDate,
        extension: dueLock.extension,
        status: courseIsComplete ? 'completed' : 'active',
        progress_percentage: courseIsComplete ? 100 : Math.min(progressPct, 99),
        lessons_percentage: lessonsPct,
        granted_at: assignment.assignedAt,
        // Same due date, minutes left and early-bonus day the My Courses card
        // shows, from the same row, so the card and this page cannot differ.
        due_date: thisRow ? this.dueDateFor(thisRow) : null,
        remaining_minutes: thisRow ? remainingMinutes(thisRow) : null,
        // The course's length: the sum of its active lessons' minutes, the
        // same figure the My learning row's totalMinutes carries.
        total_minutes: thisRow ? Number(thisRow.total_minutes ?? 0) : null,
        // Only while the early-finish bonus can still be won: not after the
        // due date, not once complete, not while locked, never for a session
        // training (learner audit 2026-12-14).
        early_by: (() => {
          const by = earlyBonusBy(dueLock.storedDueDate);
          const isSession = thisRow ? thisRow.session_id !== null : false;
          const isExternal = thisRow ? thisRow.external_certification_id !== null : false;
          const pays = thisRow ? this.rewardMapper(assignedRows, rewardCtx)(thisRow).earlyPoints > 0 : false;
          return pays && !courseIsComplete && !dueLock.locked && !isSession && !isExternal && by && by >= today()
            ? by
            : null;
        })(),
        certificate_public_id: thisRow?.certificate_public_id ?? null,
      },
      modules: shapedModules,
      assessments: assessments.map((a) => ({
        ...a,
        last_attempt: latestByAssessment.get(Number(a.id)) ?? null,
      })),
      // Under a custom rule (0108) the assessments open once the rule's lesson
      // share is done; otherwise once every lesson is.
      assessmentsUnlocked:
        totalLessons > 0 &&
        completedLessons >= lessonsRequired(courseRule, totalLessons),
      pathLock,
      skills,
      course_resources: this.shapeCourseResources(courseResources),
      // Null only if the assignment vanished between the two reads, which the
      // 404 above has already ruled out for any realistic request.
      reward: thisRow ? this.rewardMapper(assignedRows, rewardCtx)(thisRow) : null,
    };
  }

  /**
   * Course-wide files (0110) as the course page lists them: the same fields
   * as a lesson's `resources`, a link's URL inline, an upload's fetched from
   * `/learner/course-resources/:id/url` (or the admin twin) on click.
   */
  private shapeCourseResources(
    rows: Awaited<ReturnType<LearnerRepository['courseResources']>>,
  ) {
    return rows.map((r) => ({
      id: Number(r.id),
      title: r.title,
      resource_type: r.resource_type,
      source: r.source,
      file_name: r.file_name,
      file_size_bytes: r.file_size_bytes === null ? null : Number(r.file_size_bytes),
      mime_type: r.mime_type,
      url: r.source === 'link' ? r.url : null,
    }));
  }

  /* ─────────────────────────────────────────────
     GET /admin/courses/:courseId/preview  (§10.64)
  ───────────────────────────────────────────── */

  /**
   * The course exactly as a learner is shown it, for an Admin to audit and
   * test. Same payload as `courseDetail`, built from the same reads, with three
   * differences that make it a preview rather than an enrolment:
   *  - no assignment is needed, only that the course is in the Admin's
   *    content scope (own or Platform); another org's course is a 404;
   *  - a draft or archived course opens too, so it can be checked BEFORE it
   *    is published;
   *  - nothing is locked or complete, and there is no enrolment or reward:
   *    the Admin has no progress, and the preview never writes any.
   */
  async previewCourse(scope: OrgScope, adminId: number, courseId: number) {
    const course = await this.repository.findCourseForPreview(scope, courseId);
    if (!course) throw new NotFoundException('Course not found');

    const [modules, lessons, assessments, skills, courseResources] = await Promise.all([
      this.repository.activeModules(courseId),
      this.repository.lessonsWithStatus(courseId, adminId),
      // Not-yet-Live assessments too, each carrying is_active, so the
      // Admin can try one before it goes live (§10.64).
      this.repository.courseAssessments(courseId, adminId, true),
      this.competencies.courseSkillsFor(scope, courseId, adminId),
      this.repository.courseResources(courseId),
    ]);

    const byModule = new Map<number, typeof lessons>();
    for (const lesson of lessons) {
      const key = Number(lesson.module_id);
      const list = byModule.get(key);
      if (list) list.push(lesson);
      else byModule.set(key, [lesson]);
    }

    let totalLessons = 0;
    const shapedModules = modules.map((module) => {
      const moduleLessons = (byModule.get(Number(module.id)) ?? []).map((lesson) => ({
        ...lesson,
        progress_status: 'not_started',
        is_locked: false,
      }));
      totalLessons += moduleLessons.length;
      return {
        ...module,
        lessons: moduleLessons,
        total_count: moduleLessons.length,
        completed_count: 0,
      };
    });

    return {
      course: {
        ...(course as Record<string, unknown>),
        modules_count: modules.length,
        lessons_count: totalLessons,
      },
      enrollment: null,
      modules: shapedModules,
      assessments: assessments.map((a) => ({
        ...a,
        attempt_count: 0,
        best_score: null,
        has_passed: null,
        last_attempt: null,
      })),
      // Every assessment opens in a preview, so it can be tried at once.
      assessmentsUnlocked: true,
      skills: skills.map((s) => ({ ...s, earned: false, heldLevel: null })),
      course_resources: this.shapeCourseResources(courseResources),
      reward: null,
      preview: true,
    };
  }

  /* ─────────────────────────────────────────────
     GET /admin/lessons/:lessonId/preview  (§10.64)
  ───────────────────────────────────────────── */

  /**
   * One lesson as a learner is shown it, for the Admin preview: the shared
   * `shapeLesson` payload with every lesson open. No assignment or journey
   * gate applies; the scoped lesson read is the tenancy check.
   */
  async previewLesson(scope: OrgScope, adminId: number, lessonId: number) {
    const lesson = await this.repository.findLessonWithModule(scope, lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');

    const [all, resources] = await Promise.all([
      this.repository.lessonsWithStatus(Number(lesson.course_id), adminId),
      this.repository.lessonResources(lessonId),
    ]);
    return this.shapeLesson(lesson, all, resources, lessonId, true);
  }

  /* ─────────────────────────────────────────────
     GET /learner/lessons/:lessonId
  ───────────────────────────────────────────── */

  async lesson(scope: OrgScope, userId: number, lessonId: number) {
    const { lesson, all, resources } = await this.lessonAccess(scope, userId, lessonId, {
      withResources: true,
    });

    // Starts the clock a `time_spent` completion method reads (0107). Only the
    // first open counts; the Admin preview never reaches here.
    await this.repository.recordLessonView(scope, userId, lessonId);

    return this.shapeLesson(lesson, all, resources, lessonId, false);
  }

  /**
   * THE learner's right to open one lesson, shared by the lesson read and the
   * AI tutor (docs/ai-tutor/01 §3) so the two can never disagree. Throws
   * 404/403 exactly as the lesson read always has; writes nothing.
   *
   *  1. the lesson is live in this org's content scope, its module active and
   *     its course published (`findLessonWithModule(..., live = true)`, D10);
   *  2. the learner is assigned the course in THEIR org;
   *  3. the journey sequence and the due-date lock allow the course;
   *  4. the in-course sequence allows the lesson.
   *
   * Returns the course's live lessons with completion state and the ids of the
   * ones this learner may open now (`unlockedLessonIds`), which bounds what the
   * tutor may search.
   */
  async lessonAccess(
    scope: OrgScope,
    userId: number,
    lessonId: number,
    options: { withResources?: boolean } = {},
  ) {
    const lesson = await this.repository.findLessonWithModule(scope, lessonId, true);
    if (!lesson) throw new NotFoundException('Lesson not found');

    if (!(await this.repository.isAssigned(scope, userId, Number(lesson.course_id)))) {
      throw new ForbiddenException('Access denied');
    }

    /**
     * A journey's sequence is enforced here, not only drawn in the UI.
     * Otherwise the lock is a CSS rule and the next course is one URL away.
     *
     * This only ever refuses a course the learner reached THROUGH a journey
     * (`source_journey_id` set). A course an admin assigned directly is open
     * regardless of where it sits in someone's path — spec §4.3.
     */
    await this.journeys.assertCourseUnlocked(scope, userId, Number(lesson.course_id));
    // Due-date lock (D2): opening a lesson is refused too while locked.
    await this.overdueLock.assertNotLocked(scope, userId, Number(lesson.course_id));

    // One query gives every lesson in the course with its completion state,
    // which is enough to resolve both the lock check and the next-lesson link.
    // The resources come alongside it rather than after — they are needed on
    // the same render, so there is no reason to wait for one before the other.
    const [all, resources] = await Promise.all([
      this.repository.lessonsWithStatus(Number(lesson.course_id), userId),
      options.withResources ? this.repository.lessonResources(lessonId) : Promise.resolve([]),
    ]);

    assertLessonUnlocked(all, lessonId, Number(lesson.module_id));

    return {
      lesson,
      all,
      resources,
      courseId: Number(lesson.course_id),
      moduleId: Number(lesson.module_id),
      unlockedLessonIds: unlockedLessonIds(all),
    };
  }

  /**
   * The lesson payload both the learner and the Admin preview (§10.64) read,
   * so the preview cannot drift from what a learner is shown. In preview
   * nothing is locked and nothing is complete: the Admin is not a learner and
   * has no progress of their own.
   */
  private shapeLesson(
    lesson: NonNullable<Awaited<ReturnType<LearnerRepository['findLessonWithModule']>>>,
    all: Awaited<ReturnType<LearnerRepository['lessonsWithStatus']>>,
    resources: Awaited<ReturnType<LearnerRepository['lessonResources']>>,
    lessonId: number,
    preview: boolean,
  ) {
    const flatIndex = all.findIndex((l) => Number(l.id) === lessonId);
    const next = flatIndex >= 0 ? all[flatIndex + 1] : undefined;
    const prev = flatIndex > 0 ? all[flatIndex - 1] : undefined;
    const current = all[flatIndex];

    // Per-lesson lock state for the playlist sidebar, computed with the SAME
    // sequential rule `lesson()` enforces: within a module each lesson
    // opens once the previous is complete, and a module's first lesson opens
    // once the previous module is fully complete. Done once over the ordered
    // flat list, grouped by module in order.
    const moduleOrder = [...new Set(all.map((l) => Number(l.module_id)))];
    const lockedById = new Map<number, boolean>();
    let prevModuleComplete = true;
    for (const mid of moduleOrder) {
      const moduleLessons = all.filter((l) => Number(l.module_id) === mid);
      const moduleUnlocked = prevModuleComplete;
      let prevLessonComplete = true;
      for (const l of moduleLessons) {
        lockedById.set(Number(l.id), !moduleUnlocked || !prevLessonComplete);
        prevLessonComplete = l.progress_status === 'completed';
      }
      prevModuleComplete = moduleLessons.every(
        (l) => l.progress_status === 'completed',
      );
    }

    const playlist = all.map((l) => {
      const done = !preview && l.progress_status === 'completed';
      const isCurrent = Number(l.id) === lessonId;
      const locked = !preview && (lockedById.get(Number(l.id)) ?? false);
      return {
        id: l.public_id ?? Number(l.id),
        title: l.title,
        content_type: l.content_type,
        duration_minutes: l.duration_minutes ?? null,
        module_title: l.module_title ?? null,
        // One field the UI renders an icon from: a tick, the current marker, a
        // padlock, or nothing. 'completed' wins over 'current' so a finished
        // lesson you are re-reading still shows its tick.
        status: done
          ? 'completed'
          : isCurrent
            ? 'current'
            : locked
              ? 'locked'
              : 'available',
      };
    });

    return {
      lesson: {
        id: lesson.id,
        // The lesson's own PUBLIC uuid, so the URL names it by UUID (0046).
        public_id: lesson.public_id ?? null,
        title: lesson.title,
        description: lesson.description,
        content_type: lesson.content_type,
        content_url: lesson.content_url,
        // Booleans, not the R2 keys themselves: the player asks
        // GET /learner/lessons/:id/media for a signed URL when this is true.
        has_video: Boolean(lesson.video_key),
        has_captions: Boolean(lesson.caption_key),
        scorm_package_id: lesson.scorm_package_id ?? null,
        // The package's PUBLIC uuid, so the player is launched by UUID rather
        // than the sequential id (0046). Null for a non-SCORM lesson.
        scorm_package_public_id: lesson.scorm_package_public_id ?? null,
        duration_minutes: lesson.duration_minutes,
        // Present when the lesson IS a document. The file itself is fetched
        // from GET /learner/lessons/:id/media, which signs it per request —
        // the storage key never reaches the browser.
        has_document: Boolean(lesson.document_key),
        document_name: lesson.document_name ?? null,
        document_mime: lesson.document_mime ?? null,
        document_size_bytes: lesson.document_size_bytes ?? null,
        // A text lesson's article (0106), sanitised when it was saved, so the
        // player can render it as-is. Null for every other type.
        // Headings carry stable anchors (`headingAnchors`) so a tutor citation
        // can scroll to its section; the stored body keeps none.
        body_html:
          lesson.content_type === 'text' && lesson.body_html
            ? headingAnchors(lesson.body_html).html
            : null,
        // How this lesson completes (0107): the stored method or the type's
        // default, and its threshold (percent or minutes). `manual` means the
        // player shows a "Mark as complete" button instead of completing on open.
        completion_method: effectiveCompletionMethod(lesson.content_type, lesson.completion_method),
        completion_threshold: lesson.completion_threshold ?? null,
        module: { title: lesson.module_title },
        // Present only for a session lesson: there is nothing to play, so the
        // page shows when, where and with whom instead.
        session: lesson.session_id
          ? {
              id: Number(lesson.session_id),
              type: lesson.session_type,
              trainer: lesson.trainer,
              venue: lesson.venue_url,
              date: lesson.session_date,
              date_label: formatDate(lesson.session_date),
              start_time: lesson.start_time,
              end_time: lesson.end_time,
              status: displayStatus({
                status: lesson.session_status,
                date: lesson.session_date,
                start_time: lesson.start_time,
              }),
            }
          : null,
      },
      // Supporting material, listed alongside whatever the lesson's primary
      // content is. Reference only: resources carry no duration and never
      // reach learning hours, so the lesson still counts exactly once (§10.4).
      resources: resources.map((resource) => ({
        id: Number(resource.id),
        title: resource.title,
        resource_type: resource.resource_type,
        source: resource.source,
        file_name: resource.file_name,
        file_size_bytes: resource.file_size_bytes,
        mime_type: resource.mime_type,
        // A link is safe to hand over directly; an upload is not — it is
        // fetched from /learner/resources/:id/url on click.
        url: resource.source === 'link' ? resource.url : null,
      })),
      progress_status: preview ? 'not_started' : (current?.progress_status ?? 'not_started'),
      // The NEXT lesson's public uuid (0046), so "Next lesson" navigates by
      // UUID. Falls back to the integer id if a row somehow lacks one.
      next_lesson_id: next ? (next.public_id ?? Number(next.id)) : null,
      // Its title, so the completion button can name where the learner goes
      // next ("Save & move to next lesson" → that lesson).
      next_lesson_title: next ? (next.title ?? null) : null,
      // The next lesson in full, for the "Up next" end card (title, type,
      // duration). Null at the end of the course.
      next_lesson: next
        ? {
            id: next.public_id ?? Number(next.id),
            title: next.title ?? null,
            content_type: next.content_type,
            duration_minutes: next.duration_minutes ?? null,
          }
        : null,
      // The previous lesson, for the Prev button. Always unlocked (it precedes
      // the current, which is open), so navigating to it is always safe.
      prev_lesson: prev
        ? { id: prev.public_id ?? Number(prev.id), title: prev.title ?? null }
        : null,
      // The course this lesson belongs to, so the player's bar and playlist can
      // name it (the audit found "Course content" with no course named).
      course: { name: lesson.course_name ?? null, public_id: lesson.course_public_id ?? null },
      // "Lesson X of Y" — 1-based position in the whole course and the total.
      position: flatIndex >= 0 ? flatIndex + 1 : null,
      total: all.length,
      // The ordered lesson list for the collapsible playlist sidebar.
      playlist,
      // True on the Admin preview: the page shows the preview banner and
      // writes nothing (no completion, no watch time, no SCORM tracking).
      preview,
    };
  }

  async completeLesson(scope: OrgScope, userId: number, lessonId: number) {
    const lesson = await this.repository.findLessonCourse(scope, lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');

    const courseId = Number(lesson.course_id);
    if (!(await this.repository.isAssigned(scope, userId, courseId))) {
      throw new ForbiddenException('Access denied');
    }

    // Attending a session is not something the learner can assert. The admin
    // marks the session completed, and attendance decides who is credited —
    // without this, any learner could POST here and award themselves the
    // training, its learning hours and its completion.
    if (lesson.content_type === 'session') {
      throw new ForbiddenException(
        'This training is completed by your trainer once the session has ' +
          'taken place.',
      );
    }

    // Enforce the journey sequence on the WRITE too. Gating only the lesson
    // read left the lock trivially bypassable: POST the completion directly
    // and the course completes, crediting hours, a certificate and the journey
    // itself (spec §4.3).
    await this.journeys.assertCourseUnlocked(scope, userId, courseId);
    await this.overdueLock.assertNotLocked(scope, userId, courseId);

    // And the sequential lesson lock, the same rule the lesson read enforces:
    // without it a locked lesson is one POST away from being completed.
    assertLessonUnlocked(
      await this.repository.lessonsWithStatus(courseId, userId),
      lessonId,
      Number(lesson.module_id),
    );

    // The lesson's completion method (0107). A null method is today's rule
    // and never blocks; a stricter one answers 409 with what is still needed.
    if (lesson.completion_method) {
      const progress = await this.repository.completionProgress(scope, userId, lessonId);
      const blocker = completionBlocker({
        contentType: lesson.content_type,
        method: lesson.completion_method,
        threshold: lesson.completion_threshold,
        videoDurationSeconds: lesson.video_duration_seconds,
        ...progress,
      });
      if (blocker) throw new ConflictException({ message: blocker, code: 'LESSON_COMPLETION_NOT_MET' });
    }

    await this.repository.markLessonComplete(scope, userId, lessonId);
    // Finishing the last lesson can complete the course, and completing the
    // course can complete a journey. All best-effort — a certificate, badge or
    // journey failure must never break marking a lesson complete (§8.4).
    await this.certificates.autoIssue(scope, userId, courseId);
    await this.badges.syncForBestEffort(scope, userId);
    await this.journeys.onCourseProgress(scope, userId, courseId);
    // Record any competencies the course imparts (spec ai-insights.md).
    await this.competencies.onCourseCompleted(scope, userId, courseId);

    return { message: 'Lesson marked as complete' };
  }

  /* ─────────────────────────────────────────────
     Session trainings
  ───────────────────────────────────────────── */

  /**
   * A live session's deadline is the day it is held; every other course keeps
   * the generic window after assignment. Without this a session scheduled for
   * next week reported a due date a month out, and it stayed in "upcoming
   * deadlines" long after the sitting had passed.
   */
  private dueDateFor(row: {
    assigned_at: string;
    due_date?: string | null;
    session_date?: string | null;
  }): string | null {
    /*
     * Owner, 2026-12-08: every due date is L&D's, STORED on the assignment
     * (a Self-enrolment stores one too). A session course reads its session
     * date. Nothing is computed: no date stored means "No due date".
     */
    const set = (row.due_date || '').slice(0, 10);
    return set || row.session_date || null;
  }

  /** The session behind a training card, or null for a catalog course. */
  private sessionOf(row: {
    session_id?: number | null;
    session_type?: string | null;
    trainer?: string | null;
    venue_url?: string | null;
    session_department?: string | null;
    session_date?: string | null;
    session_start_time?: string | null;
    session_end_time?: string | null;
    session_status?: string | null;
  }) {
    if (!row.session_id) return null;

    return {
      id: Number(row.session_id),
      type: row.session_type ?? 'ILT',
      trainer: row.trainer ?? null,
      venue: row.venue_url ?? null,
      department: row.session_department ?? null,
      date: row.session_date ?? null,
      date_label: formatDate(row.session_date ?? ''),
      start_time: row.session_start_time ?? null,
      end_time: row.session_end_time ?? null,
      status: displayStatus({
        status: row.session_status,
        date: row.session_date,
        start_time: row.session_start_time,
      }),
    };
  }

  /* ─────────────────────────────────────────────
     GET /learner/progress
  ───────────────────────────────────────────── */

  async progress(scope: OrgScope, userId: number) {
    const [assigned, lessonProgress, scormRows, minutes, scormBuckets, attempts, orgGoal] =
      await Promise.all([
        this.repository.assignedCourses(scope, userId),
        this.repository.courseLessonProgress(scope, userId),
        this.repository.scormForAssignedCourses(scope, userId),
        this.hours.lessonMinutes(scope, currentMonthKey(), previousMonthKey(), monthWeeks()),
        this.hours.scormMinutes(scope, currentMonthKey(), previousMonthKey(), monthWeeks()),
        this.repository.allAttempts(scope, userId),
        this.orgGoal(scope),
      ]);
    const monthlyGoal = orgGoal.monthly;

    const progressByCourse = new Map(
      lessonProgress.map((r) => [Number(r.course_id), r]),
    );

    const scormByCourse = new Map<number, typeof scormRows>();
    for (const row of scormRows) {
      const key = Number(row.course_id);
      const list = scormByCourse.get(key);
      if (list) list.push(row);
      else scormByCourse.set(key, [row]);
    }

    const courseHistory = assigned.map((course) => {
      const courseId = Number(course.course_id);
      const counts = progressByCourse.get(courseId);
      const total = Number(counts?.total ?? 0);
      const done = Number(counts?.done ?? 0);
      const scorm = scormByCourse.get(courseId) ?? [];

      let minutesSpent = Number(course.completed_minutes);
      let scormScore: number | null = null;
      let scormPassed: boolean | null = null;
      let partialBonus = 0;

      for (const row of scorm) {
        if (row.total_time) minutesSpent += parseScormDuration(row.total_time);

        if (row.score_raw !== null) {
          const raw = Number(row.score_raw);
          const max = row.score_max ? Number(row.score_max) : 100;
          const pct = max > 0 ? Math.round((raw / max) * 100) : raw;
          if (scormScore === null || pct > scormScore) scormScore = pct;
        }

        if (row.success_status === 'passed' || row.lesson_status === 'passed') {
          scormPassed = true;
        } else if (
          (row.success_status === 'failed' || row.lesson_status === 'failed') &&
          scormPassed !== true
        ) {
          scormPassed = false;
        }

        const isDone =
          row.completion_status === 'completed' ||
          row.lesson_status === 'passed' ||
          row.lesson_status === 'completed';
        // Partial progress from the STORED progress_measure (§0048) — the same
        // column My Courses, the dashboard and the course detail read, so the
        // four screens agree. It already covers both SCORM 2004's
        // progress_measure and the recognised 1.2 suspend_data bitfield, so the
        // old inline cmi_data re-parse (2004 only) is gone.
        if (!isDone && row.progress_measure !== null && total > 0) {
          const pm = Number(row.progress_measure);
          if (Number.isFinite(pm) && pm > 0) {
            partialBonus += pm * (1 / total) * 100;
          }
        }
      }

      const rawPct = total > 0 ? (done / total) * 100 + partialBonus : 0;
      const pct = Math.min(Math.round(rawPct), done >= total ? 100 : 99);

      const quizScore =
        course.best_score !== null ? Number(course.best_score) : null;
      const score = quizScore ?? scormScore;
      const hasPassed =
        course.has_passed !== null
          ? Number(course.has_passed) === 1
          : scormPassed;

      // The one rule (course-status.ts), in this page's spaced vocabulary.
      const shared = courseStatus({
        pct: done >= total && total > 0 ? 100 : pct,
        // A Live assessment counts even while untried, as on My Courses.
        hasAssessment: hasPassed !== null || Number(course.assessment_count) > 0,
        hasPassed,
        ...ruleOf(course),
      });
      const status = ({
        assigned: 'not started',
        'in-progress': 'in progress',
        completed: 'completed',
        failed: 'failed',
      } as const)[shared];

      const h = Math.floor(minutesSpent / 60);
      const m = Math.round(minutesSpent % 60);

      return {
        id: courseId,
        name: course.name,
        type: scorm.length > 0 ? 'SCORM' : 'VIDEO',
        status,
        progress: pct,
        score,
        timeSpent: minutesSpent < 1 ? null : h > 0 ? `${h}h ${m}m` : `${m}m`,
        hasPassed,
        /* WHAT KIND of learning this is, so the caller can split the list
           without re-deriving the rule. `kind` is a partition and the
           precedence matches LearningHoursRepository.learningTypeExpr —
           session first, then path, then course — so the Learning History
           tabs and the hours breakdown agree about which bucket a row is
           in. They would drift the first time one of them was edited
           alone. */
        kind:
          course.session_id !== null
            ? 'session'
            : course.source_journey_id !== null
              ? 'path'
              : 'course',
        completedExternally: course.external_certification_id !== null,
        sessionType: course.session_type ?? null,
        sessionDate: course.session_date ?? null,
        sessionStatus: course.session_status ?? null,
        trainer: course.trainer ?? null,
        venue: course.venue_url ?? null,
        /* When this course is due, so My Progress can surface Deadlines &
           At-Risk. A session training is due on its sitting date; everything
           else none (owner 2026-12-08: only stored dates, the same rule My Courses uses). */
        dueDate: this.dueDateFor(course),
      };
    });

    const mine = minutes.find((r) => Number(r.user_id) === userId);
    const scorm = scormBuckets.get(userId);
    const allTimeHours = round1(
      Number(mine?.all_time ?? 0) / 60 + (scorm?.all ?? 0) / 60,
    );
    const thisMonth = round1(
      Number(mine?.this_month ?? 0) / 60 + (scorm?.thisMonth ?? 0) / 60,
    );
    const lastMonth = round1(
      Number(mine?.last_month ?? 0) / 60 + (scorm?.lastMonth ?? 0) / 60,
    );

    const scores = courseHistory
      .map((c) => c.score)
      .filter((s): s is number => s !== null);

    const best = new Map<string, (typeof attempts)[number]>();
    for (const attempt of attempts) {
      const key = `${attempt.course_name}::${attempt.assessment_title}`;
      const existing = best.get(key);
      if (!existing || Number(attempt.score) > Number(existing.score)) {
        best.set(key, attempt);
      }
    }

    const [
      lessonEvents,
      assessEvents,
      assignEvents,
      scormEvents,
      paths,
      hoursByPeriod,
      certs,
    ] = await Promise.all([
      this.repository.lessonEvents(scope, userId, 5),
      this.repository.assessmentEvents(scope, userId, 5),
      this.repository.assignmentEvents(scope, userId, 100),
      this.repository.scormEvents(scope, userId, 5),
      /* The paths tab reads the SERVICE that owns learning paths, never a
         second query of its own (§3.2) — so what My Progress says about a
         path cannot disagree with the Learning Paths page itself. */
      this.journeys.listForLearner(scope, userId, { limit: 100 }),
      this.hours.learnerHoursTrend(scope, userId),
      /* Count only — the certificates module owns the definition, so the KPI
         tile cannot disagree with the Certifications page. */
      this.certificates.listForLearner(scope, userId),
    ]);

    const timeline = [
      ...lessonEvents.map((e) => ({
        type: 'lesson', title: e.title, course: e.course_name, time: e.event_time,
        timeLabel: relativeTime(e.event_time), dateLabel: formatDate(e.event_time),
      })),
      ...assessEvents.map((e) => ({
        type: 'assessment', title: e.title, course: e.course_name, time: e.event_time,
        timeLabel: relativeTime(e.event_time), dateLabel: formatDate(e.event_time),
        passed: Number(e.is_passed) === 1,
      })),
      ...assignEvents.map((e) => ({
        type: 'assignment', title: `Assigned: ${e.title}`, course: e.title,
        time: e.event_time, timeLabel: relativeTime(e.event_time),
        dateLabel: formatDate(e.event_time),
      })),
      ...scormEvents.map((e) => ({
        type: 'scorm', title: e.title, course: e.course_name, time: e.event_time,
        timeLabel: relativeTime(e.event_time), dateLabel: formatDate(e.event_time),
        scormStatus: e.completion_status || e.lesson_status,
      })),
    ]
      .sort((a, b) => (b.time || '').localeCompare(a.time || ''))
      .slice(0, 15);

    const SHARED = { 'not started': 'assigned', 'in progress': 'in-progress', completed: 'completed', failed: 'failed' } as const;
    const progressSummary = courseSummary(
      courseHistory.map((c) => ({
        status: SHARED[c.status as keyof typeof SHARED] ?? 'assigned',
        dueDate: c.dueDate,
        isSession: c.kind === 'session',
      })),
      today(),
    );
    const completed = courseHistory.filter((c) => c.status === 'completed' && c.kind !== 'session');
    const passedCount = attempts.filter(
      (a) => Number(a.is_passed) === 1,
    ).length;

    return {
      summary: {
        // Courses only; sessions are `sessions` (course-status.ts, audit X1).
        assigned: progressSummary.courses,
        sessions: progressSummary.sessions,
        completed: progressSummary.completed,
        inProgress: progressSummary.inProgress,
        failed: progressSummary.failed,
        overdue: progressSummary.overdue,
        completionRate: progressSummary.completionRate ?? 0,
        avgScore: scores.length
          ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
          : null,
        bestScore: scores.length ? Math.max(...scores) : null,
        allTimeHours,
        certificates: Array.isArray(certs)
          ? certs.filter((c) => !c.isRevoked).length
          : 0,
      },
      courseHistory,
      assessmentPerformance: {
        avgScore: attempts.length
          ? Math.round(
              attempts.reduce((s, a) => s + Number(a.score), 0) / attempts.length,
            )
          : null,
        bestScore: attempts.length
          ? Math.max(...attempts.map((a) => Number(a.score)))
          : null,
        passRate: attempts.length
          ? Math.round((passedCount / attempts.length) * 100)
          : null,
        attempts: [...best.values()].map((a) => ({
          courseName: a.course_name,
          assessmentTitle: a.assessment_title,
          score: Number(a.score),
          passed: Number(a.is_passed) === 1,
        })),
      },
      learningHours: {
        thisMonth,
        lastMonth,
        allTime: allTimeHours,
        diff: round1(thisMonth - lastMonth),
        ...goalStatus(thisMonth, monthlyGoal),
        yearlyGoal: orgGoal.yearly,
        goalYear: orgGoal.year,
      },
      /* The same rows the Courses tab shows, split by kind. Sessions and
         learning paths are NOT courses in this list for the reason
         TASTE §10.3.1.17 gives: a session's only honest progress is "wait
         for the day", and a path is a wrapper whose progress is its own
         steps. One list of all three would have to pick one vocabulary and
         be wrong for two of them. */
      learningHistory: {
        // Every assigned course, path steps included, so this list matches
        // the "Courses assigned" tile (audit PR1). A row from a path keeps
        // kind 'path' so the table can label it.
        courses: courseHistory.filter((c) => c.kind !== 'session'),
        paths: paths.journeys,
        sessions: courseHistory.filter((c) => c.kind === 'session'),
      },
      /* Hours, not minutes, and converted HERE rather than in the browser:
         every other figure this endpoint sends is already hours, and one
         payload carrying both units is how a chart ends up sixty times too
         tall. */
      hoursByPeriod: {
        weekly: periodHours(hoursByPeriod.weekly),
        monthly: periodHours(hoursByPeriod.monthly),
        quarterly: periodHours(hoursByPeriod.quarterly),
        yearly: periodHours(hoursByPeriod.yearly),
      },
      hoursByYear: yearlyHours(hoursByPeriod.yearly, monthlyGoal),
      skills: skillTags(completed.map((c) => c.name)),
      timeline,
    };
  }

  /* ─────────────────────────────────────────────
     GET /learner/achievements
  ───────────────────────────────────────────── */

  async achievements(scope: OrgScope, userId: number) {
    const [standings, history] = await Promise.all([
      this.leaderboard_.standings(scope),
      this.leaderboard_.history(scope, userId, 20),
    ]);

    const myStanding = standings.entries.find((e) => e.id === userId) ?? null;
    const realPoints = myStanding?.points ?? 0;
    const pointsPaused = standings.scoring.paused;
    // Null when the board is off or the learner opted out (0064).
    const rank = publicRank(standings, myStanding);

    // Persisted on award, never recomputed (spec §4.5) — `points` is passed in
    // so this does not re-run the leaderboard's own bulk query a second time.
    const { stats } = await this.badges.syncFor(scope, userId, realPoints);
    const earned = await this.badges.earnedKeys(scope, userId);

    // The nine badges this page has always shown — the three journey
    // milestones (`journeysCompleted`) are new, and belong to the dedicated
    // `GET /learner/badges` endpoint instead of changing what this one has
    // always returned (spec: "keep the SAME response shape").
    const badges = BADGE_CATALOGUE.filter((def) => def.metric !== 'journeysCompleted').map(
      (def) => ({
        id: def.id,
        tier: toDisplayTier(def.tier),
        title: def.label,
        desc: def.description,
        icon: def.icon,
        earned: earned.has(def.id),
      }),
    );
    // The badge the learner is closest to by its own rule (learner audit
    // 2026-12-14), not simply the first unearned one in catalogue order.
    const nextDef = pickNextBadge(
      BADGE_CATALOGUE.filter((def) => def.metric !== 'journeysCompleted' && !earned.has(def.id)),
      stats as unknown as Record<string, number>,
      { pointsPaused },
    );
    const next = nextDef ? (badges.find((b) => b.id === nextDef.id) ?? null) : null;
    const hidePointsHint = pointsPaused && next !== null && BADGES[next.id].metric === 'points';

    // The ledger the board is summed from (`LeaderboardService.history`), so
    // every row here is a payment the board actually made, at its real value.
    const pointsHistory = history.map((e) => ({
      activity: e.activity,
      detail: e.detail,
      date: formatDate(e.earnedAt),
      points: e.points,
      type: e.rule,
    }));

    return {
      summary: {
        // Zero while paused, but badges above were synced on the REAL total.
        points: pointsPaused ? 0 : realPoints,
        pointsPaused,
        rank,
        // Out of the people actually ranked, so "#4 of 20" counts only
        // participants (0064).
        rankOf: standings.ranked.length,
        // Which board `rank` is on: the all-time organisation board. The
        // Leaderboard page opens on this month, so the month's place is sent
        // too, and the page can name the period it shows (learner audit
        // 2026-12-14: "#3 of 7" here beside "#2 of 5 this month" there).
        rankBasis: 'all_time' as const,
        monthRank: rank === null ? null : (myStanding?.monthRank ?? null),
        monthRankOf: standings.byMonth.length,
        // Why `rank` may be null, so the page can say which.
        leaderboardEnabled: standings.settings.enabled,
        leaderboardHidden: myStanding?.hidden ?? false,
        earnedCount: badges.filter((b) => b.earned).length,
      },
      badges,
      nextBadge: next
        ? {
            ...next,
            // A points badge's hint would reveal the real total, so it is
            // withheld while points are paused.
            hint: hidePointsHint ? null : badgeHint(BADGES[next.id], stats[BADGES[next.id].metric]),
            // The hint's ingredients, so a client can say it in the learner's
            // language (specs/i18n.md); `hint` stays the English sentence.
            hint_params: hidePointsHint
              ? null
              : {
                  metric: BADGES[next.id].metric,
                  threshold: BADGES[next.id].threshold,
                  remaining: Math.max(BADGES[next.id].threshold - stats[BADGES[next.id].metric], 0),
                },
            // Progress toward THIS badge's rule, or null: null for a one-event
            // badge (a score, finishing early) and when nothing counts yet.
            // The page shows a bar only when this is set.
            progress: hidePointsHint ? null : badgeProgress(BADGES[next.id], stats[BADGES[next.id].metric]),
          }
        : null,
      pointsHistory,
    };
  }

  /* ─────────────────────────────────────────────
     GET /learner/leaderboard
  ───────────────────────────────────────────── */

  async leaderboard(scope: OrgScope, userId: number) {
    const [{ entries, ranked, byMonth, recognition, settings, scoring, hiddenCount }, pathBonus] =
      await Promise.all([this.leaderboard_.standings(scope), this.repository.pathBonusRange(scope)]);

    // The organization's switch (0064), refused the way the community refuses
    // when it is off, so the page can render a plain "turned off" state.
    if (!settings.enabled) {
      throw new ForbiddenException('The leaderboard is turned off for your organization');
    }

    // Points paused (gamification off): every points figure a learner sees is
    // 0, and the page says so. Ranks and badges are untouched.
    const paused = scoring.paused;
    const shown = (n: number) => (paused ? 0 : n);

    const decorate = (e: (typeof ranked)[number]) => ({
      id: e.id,
      // Colleagues see the organization's chosen name display, never the
      // full name unless the organization chose it (0064).
      name: e.publicName,
      initials: initialsOf(e.firstName, e.lastName),
      // The uploaded profile picture, shown in place of the coloured initials
      // when the learner has one (My Profile). Null falls back to initials.
      avatarUrl: e.avatarUrl ?? null,
      dept: e.dept,
      color: avatarColor(e.name),
      allTimeRank: e.rank,
      monthRank: e.monthRank,
      allTimePoints: shown(e.points),
      monthPoints: shown(e.monthPoints),
      badges: e.badges,
      // The rank basis below the podium (§10.5), so the board can show it.
      completionPct: e.completionPct,
      // Not displayed — the client re-ranks the dept-filtered view and breaks a
      // points tie by who earned it first, matching the server (§10.5).
      lastEarnedAt: e.lastEarnedAt,
      isYou: e.id === userId,
    });

    const allLearners = ranked.map(decorate);
    const top3 = allLearners.slice(0, 3);
    const podium = [
      top3[1] ? { ...top3[1], podiumPos: 2 } : null,
      top3[0] ? { ...top3[0], podiumPos: 1 } : null,
      top3[2] ? { ...top3[2], podiumPos: 3 } : null,
    ].filter(Boolean);

    // Recognition cards carry the full name for admin use; a learner sees the
    // public one in its place.
    const withYou = (card: { id: number; name: string; publicName: string } | null) => {
      if (!card) return null;
      const { publicName, ...rest } = card;
      const card_ = { ...rest, name: publicName, isYou: card.id === userId };
      // Learner of the Month carries a points figure; paused shows 0.
      return 'points' in card_ ? { ...card_, points: shown((card_ as { points: number }).points) } : card_;
    };
    const mine = entries.find((e) => e.id === userId) ?? null;

    return {
      /* The rules, from the same constants the board pays out with
         (`modules/leaderboard/points.ts`). Sent rather than mirrored in the
         browser so the explanation cannot drift from the arithmetic. */
      /* Every ACTIVE rule, top score (90%+) and the learning path bonus
         included (learner audit 2026-12-14). A path's bonus is set per path:
         `points` is that value when every live path pays the same, else null
         with `pointsMin` / `pointsMax` and a "50 to 150, set per path" label.
         The path rule is left out when no live path pays a bonus. */
      pointRules: POINT_RULES.filter((r) => scoring.values.enabled[r.key] !== false)
        .filter((r) => r.key !== 'journey_completed' || pathBonus.paths > 0)
        .map((r) => {
          if (r.key === 'journey_completed') {
            const same = pathBonus.min !== null && pathBonus.min === pathBonus.max;
            return {
              key: r.key,
              activity: r.activity,
              earnedBy: r.earnedBy,
              points: same ? pathBonus.min : null,
              pointsMin: pathBonus.min,
              pointsMax: pathBonus.max,
              pointsLabel: same ? (r.pointsLabel ?? 'set per path') : `${pathBonus.min} to ${pathBonus.max}, set per path`,
              ...(r.note ? { note: r.note } : {}),
            };
          }
          return {
            key: r.key,
            activity: r.activity,
            earnedBy: r.earnedBy,
            points: r.pointsEditable ? (scoring.values.points[r.key] ?? r.defaultPoints) : null,
            ...(r.pointsLabel ? { pointsLabel: r.pointsLabel } : {}),
            ...(r.note ? { note: r.note } : {}),
          };
        }),
      pointNotes: POINTS_NOTES,
      scoring: { paused, locked: scoring.locked, lockedAt: scoring.lockedAt },
      me: allLearners.find((l) => l.isYou) ?? null,
      /*
       * Privacy (0064). `you` is the learner's OWN standing, given whether or
       * not they take part, so an opted-out learner still sees their points.
       * `hiddenCount` lets the page say that some colleagues chose not to
       * appear, without saying who.
       */
      privacy: {
        nameDisplay: settings.nameDisplay,
        hiddenCount,
        you: mine
          ? {
              hidden: mine.hidden,
              allTimePoints: shown(mine.points),
              monthPoints: shown(mine.monthPoints),
            }
          : null,
      },
      recognition: {
        learnerOfMonth: withYou(recognition.learnerOfMonth),
        quickLearner: withYou(recognition.quickLearner),
        assessmentTopper: withYou(recognition.assessmentTopper),
      },
      podium,
      allLearners,
      departments: [
        'All Departments',
        ...new Set(ranked.map((l) => l.dept).filter(Boolean)),
      ].sort((a, b) =>
        a === 'All Departments' ? -1 : b === 'All Departments' ? 1 : a.localeCompare(b),
      ),
      byMonth: byMonth.map(decorate),
    };
  }

  /* ─────────────────────────────────────────────
     GET /learner/learning-hours
  ───────────────────────────────────────────── */

  async learningHours(scope: OrgScope, userId: number) {
    const [me, profiles, minutes, scormBuckets, courseHours, contentRows, orgGoal, externalHours] =
      await Promise.all([
      this.repository.findUser(scope, userId),
      this.repository.allLearnerProfiles(scope),
      this.hours.lessonMinutes(scope, currentMonthKey(), previousMonthKey(), monthWeeks()),
      this.hours.scormMinutes(scope, currentMonthKey(), previousMonthKey(), monthWeeks()),
      this.repository.monthlyHoursByCourse(scope, userId, currentMonthKey()),
      this.repository.courseContentTypes(scope, userId),
      this.orgGoal(scope),
      this.repository.monthlyExternalHours(scope, userId, currentMonthKey()),
    ]);
    const monthlyGoal = orgGoal.monthly;

    const myDept = me?.department || 'Unknown';
    const minutesByUser = new Map(
      minutes.map((row) => [Number(row.user_id), row]),
    );

    /** Total hours for a learner in a period, lessons + SCORM. */
    const hours = (
      id: number,
      pick: (row: (typeof minutes)[number]) => number,
      scormPick: (b: { all: number; thisMonth: number; lastMonth: number; weeks: number[] }) => number,
    ) => {
      const row = minutesByUser.get(id);
      const scorm = scormBuckets.get(id);
      const lessonMins = row ? Number(pick(row)) : 0;
      const scormMins = scorm ? scormPick(scorm) : 0;
      return round1((lessonMins + scormMins) / 60);
    };

    const thisMonth = hours(userId, (r) => r.this_month, (b) => b.thisMonth);
    const lastMonth = hours(userId, (r) => r.last_month, (b) => b.lastMonth);
    const allTime = hours(userId, (r) => r.all_time, (b) => b.all);
    const goal = goalStatus(thisMonth, monthlyGoal);
    const goalPct = goal.goalPct;

    /* The same four granularities My Progress draws, from the same service
       method (§10.27) — so a learner who checks one page against the other
       cannot find two different answers for the same week. */
    const trend = await this.hours.learnerHoursTrend(scope, userId);
    const now = referenceNow();
    const hoursByPeriod = {
      weekly: withGoals(periodHours(trend.weekly), 'weekly', now, monthlyGoal),
      monthly: withGoals(periodHours(trend.monthly), 'monthly', now, monthlyGoal),
      quarterly: withGoals(periodHours(trend.quarterly), 'quarterly', now, monthlyGoal),
      yearly: withGoals(periodHours(trend.yearly), 'yearly', now, monthlyGoal),
    };

    const peers = profiles
      .filter((p) => (p.department || 'Unknown') === myDept)
      .map((p) => {
        const tm = hours(Number(p.id), (r) => r.this_month, (b) => b.thisMonth);
        const gp = monthlyGoal > 0 ? Math.min(Math.round((tm / monthlyGoal) * 100), 100) : 0;
        return {
          id: Number(p.id),
          name: `${p.first_name} ${p.last_name}`,
          dept: p.department,
          thisMonth: tm,
          lastMonth: hours(Number(p.id), (r) => r.last_month, (b) => b.lastMonth),
          allTime: hours(Number(p.id), (r) => r.all_time, (b) => b.all),
          goalPct: gp,
          // The SAME four bands as the learner's own meter. A peer row used
          // to say "Close" at 60% while the summary said "On Track" at 50%,
          // so two figures on one page were scored on different scales.
          status: goalBand(gp),
          isYou: Number(p.id) === userId,
        };
      })
      .sort((a, b) => b.thisMonth - a.thisMonth || b.allTime - a.allTime);

    const myRank = peers.findIndex((p) => p.isYou) + 1;
    const depts = [
      ...new Set(profiles.map((p) => p.department || 'Unknown')),
    ].sort();

    const orgOverview = depts.map((dept) => {
      const members = profiles.filter(
        (p) => (p.department || 'Unknown') === dept,
      );
      let total = 0;
      let onTrack = 0;
      for (const member of members) {
        const h = hours(Number(member.id), (r) => r.this_month, (b) => b.thisMonth);
        total += h;
        if (h >= monthlyGoal) onTrack++;
      }
      return {
        dept,
        totalHours: round1(total),
        avgHours: members.length ? round1(total / members.length) : 0,
        onTrack,
        total: members.length,
        isYourDept: dept === myDept,
      };
    });

    const weeklyTrend = monthWeeks().map((week, index) => {
      const entry: Record<string, string | number> = { week: week.label };
      for (const dept of depts) {
        const members = profiles.filter(
          (p) => (p.department || 'Unknown') === dept,
        );
        let total = 0;
        for (const member of members) {
          total += hours(
            Number(member.id),
            (r) => [r.w1, r.w2, r.w3, r.w4][index],
            (b) => b.weeks[index],
          );
        }
        entry[dept] = round1(total);
      }
      return entry;
    });

    /* Training-mode breakdown for this month. */
    const typesByCourse = new Map(
      contentRows.map((r) => [
        Number(r.course_id),
        (r.content_types || '').split(',').filter(Boolean),
      ]),
    );

    const modeMap: Record<string, number> = {};
    for (const row of courseHours) {
      const mode = modeOf(typesByCourse.get(Number(row.course_id)) ?? []);
      modeMap[mode] = (modeMap[mode] ?? 0) + Number(row.hrs);
    }
    const scormHours = round1((scormBuckets.get(userId)?.thisMonth ?? 0) / 60);
    if (scormHours > 0) {
      modeMap['eLearning / SCORM'] =
        (modeMap['eLearning / SCORM'] ?? 0) + scormHours;
    }
    // Learning done elsewhere (0130), self-reported: its own labelled mode.
    if (externalHours > 0) {
      modeMap[EXTERNAL_SOURCE_LABEL] = (modeMap[EXTERNAL_SOURCE_LABEL] ?? 0) + round1(externalHours);
    }
    const totalModeHours =
      Object.values(modeMap).reduce((s, v) => s + v, 0) || 1;

    return {
      summary: {
        thisMonth, lastMonth, allTime,
        // goalPct / goal / remaining / statusLabel all come from the one
        // definition (`goalStatus`), which My Progress reads too — the two
        // screens sit one click apart and must not disagree about whether
        // somebody has met their goal.
        ...goal,
        yearlyGoal: orgGoal.yearly,
        goalYear: orgGoal.year,
        diff: round1(thisMonth - lastMonth),
        deptRank: myRank, deptTotal: peers.length, dept: myDept,
        gapToFirst:
          myRank === 1 ? 0 : Math.max(0, round1((peers[0]?.thisMonth ?? 0) - thisMonth)),
      },
      hoursByPeriod,
      // What each kind in hoursByPeriod is called. `external` is learning
      // done elsewhere, self-reported (0130).
      kindLabels: { course: 'Courses', path: 'Learning paths', session: 'Live sessions', external: EXTERNAL_SOURCE_LABEL },
      weeklyTrend,
      depts,
      // Order by hours, not a fixed list — the modes are derived now, so a
      // hard-coded ordering would drop any mode not in it.
      modeBreakdown: Object.keys(modeMap)
        .filter((m) => modeMap[m] > 0)
        .sort((a, b) => modeMap[b] - modeMap[a])
        .map((mode) => ({
          mode,
          hours: round1(modeMap[mode]),
          pct: Math.round((modeMap[mode] / totalModeHours) * 100),
          // No colour: the client picks from the brand ramp. The hex values
          // that used to be here were off-palette (TASTE §10.1).
        })),
      deptPeers: peers,
      orgOverview,
    };
  }

  /* ─────────────────────────────────────────────
     POST /learner/change-password
  ───────────────────────────────────────────── */

  /*
   * changePassword moved to AuthService — see auth.controller.ts. Removed
   * rather than left unreachable: two copies of a password rule is exactly how
   * they come to disagree, and this one could no longer be called.
   */

  /**
   * `GET /api/learner/team` — the manager's Team Learning module.
   *
   * **The team is DIRECT REPORTS** (`users.manager_id`), not the caller's
   * department. `0033` records why the definition moved: a department is a
   * reporting dimension, not a team, so two managers in one department each
   * saw the other's people and neither could have a report outside it.
   *
   * Scope still comes from the caller's own row, never the request. A manager
   * with no reports sees an EMPTY team rather than a department or an
   * organization — a visible nothing beats a silent leak (§3.5).
   *
   * Hours come from `LearningHoursService`, not a second sum (§10.4), which
   * is what lets this page state a monthly figure that agrees with the
   * learner's own Learning Hours page.
   */
  async team(scope: OrgScope, userId: number) {
    const [rows, minutesByUser, orgGoal] = await Promise.all([
      this.repository.directReports(scope.organizationId, userId),
      this.hours.minutesByUser(scope),
      this.orgGoal(scope),
    ]);
    const monthlyHoursGoal = orgGoal.monthly;

    if (rows.length === 0) {
      return {
        team: [],
        summary: {
          size: 0,
          completed: 0,
          inProgress: 0,
          notStarted: 0,
          coursesAssigned: 0,
          coursesCompleted: 0,
          completionPct: 0,
          avgScore: null,
          hoursThisMonth: 0,
          avgHoursPerMonth: 0,
          onTrackForHours: 0,
          monthlyHoursGoal,
          needsAttention: 0,
          note:
            'Nobody reports to you yet. An admin sets a manager on each ' +
            'person from Manage Users, and they appear here as soon as ' +
            'they do.',
        },
        actions: [],
      };
    }

    // Each direct report's gained skills (manager view, 2026-12-01): the same
    // people this page already shows, so no wider visibility than progress.
    const skillsByUser = await this.competencies.skillsByUser(
      scope,
      rows.map((r) => Number(r.id)),
    );

    const team = rows.map((r) => {
      const assigned = Number(r.assigned ?? 0);
      const completedCourses = Number(r.completed ?? 0);
      const totalLessons = Number(r.total_lessons ?? 0);
      const doneLessons = Number(r.done_lessons ?? 0);
      const progressPct =
        totalLessons > 0 ? Math.round((doneLessons / totalLessons) * 100) : 0;
      const mins = minutesByUser.get(Number(r.id));
      const hoursThisMonth = Math.round(((mins?.thisMonth ?? 0) / 60) * 10) / 10;

      /*
       * Three states, from the same definition the rest of the product uses
       * (§10.12's `statusOf`): finished everything assigned, started but not
       * finished, or opened nothing. Somebody with no assignment at all is
       * "not started" rather than a fourth state — they have nothing to do,
       * which is the manager's problem to fix, not a status to invent.
       */
      let status: 'completed' | 'in_progress' | 'not_started';
      // Completed = every assigned course completed (course-complete.sql.ts).
      if (assigned > 0 && Number(r.completed) >= assigned) {
        status = 'completed';
      } else if (doneLessons > 0 || Number(r.completed) > 0) {
        status = 'in_progress';
      } else {
        status = 'not_started';
      }

      return {
        id: Number(r.id),
        name: `${r.first_name} ${r.last_name}`,
        department: r.department,
        jobRole: r.job_role,
        status,
        coursesAssigned: assigned,
        coursesCompleted: completedCourses,
        progressPct,
        // Null, never 0: "no assessment taken" and "scored zero" are
        // different facts and must not render alike (§10.3.1.8).
        score: r.best_score !== null ? Math.round(Number(r.best_score)) : null,
        passed: Number(r.passes ?? 0) > 0,
        hoursThisMonth,
        hoursAllTime: Math.round(((mins?.all ?? 0) / 60) * 10) / 10,
        onTrackForHours: hoursThisMonth >= monthlyHoursGoal,
        lastActiveAt: r.last_active_at ?? null,
        skills: (skillsByUser.get(Number(r.id)) ?? []).map((k) => ({
          skill: k.skill,
          domain: k.domain,
          level: k.level,
          sourceCourse: k.source_course,
          earnedAt: k.earned_at,
        })),
      };
    });

    const assigned = team.reduce((n, m) => n + m.coursesAssigned, 0);
    const completedCourses = team.reduce((n, m) => n + m.coursesCompleted, 0);
    const scored = team.filter((m) => m.score !== null);
    const hoursThisMonth =
      Math.round(team.reduce((n, m) => n + m.hoursThisMonth, 0) * 10) / 10;

    /*
     * ACTION REQUIRED — the panel that makes this page worth opening.
     *
     * Only things a manager can actually do something about, each naming the
     * person and the gap. An empty list renders as "nothing needs attention",
     * which is a claim worth making explicitly: an admin should be able to
     * tell it from a panel that failed to load (§10.3.1.11).
     */
    const actions = team
      .filter((m) => !m.onTrackForHours || m.status === 'not_started')
      .map((m) => ({
        userId: m.id,
        name: m.name,
        kind: m.status === 'not_started' && m.coursesAssigned > 0
          ? ('not_started' as const)
          : ('behind_hours' as const),
        detail:
          m.status === 'not_started' && m.coursesAssigned > 0
            ? `${m.name.split(' ')[0]} has not started ${m.coursesAssigned} assigned course${m.coursesAssigned === 1 ? '' : 's'}`
            : `${m.name.split(' ')[0]} at ${m.hoursThisMonth}h of ${monthlyHoursGoal}h goal`,
      }));

    return {
      team,
      summary: {
        size: team.length,
        completed: team.filter((m) => m.status === 'completed').length,
        inProgress: team.filter((m) => m.status === 'in_progress').length,
        notStarted: team.filter((m) => m.status === 'not_started').length,
        coursesAssigned: assigned,
        coursesCompleted: completedCourses,
        completionPct:
          assigned > 0 ? Math.round((completedCourses / assigned) * 100) : 0,
        // Averaged over the people who HAVE a score, not over the team — one
        // untested person would otherwise drag the average toward zero and
        // read as poor performance rather than missing data.
        avgScore:
          scored.length > 0
            ? Math.round(
                scored.reduce((n, m) => n + (m.score ?? 0), 0) / scored.length,
              )
            : null,
        hoursThisMonth,
        avgHoursPerMonth:
          team.length > 0
            ? Math.round((hoursThisMonth / team.length) * 10) / 10
            : 0,
        onTrackForHours: team.filter((m) => m.onTrackForHours).length,
        monthlyHoursGoal,
        needsAttention: actions.length,
        note: null,
      },
      actions,
    };
  }

  /**
   * Prod one report about their learning — the mock's "Nudge".
   *
   * A notification, not an email: this product has no mail transport, and a
   * button that silently sends nothing would be worse than no button. The
   * manager is NAMED in it, unlike session feedback, because a nudge from
   * nobody is just nagging — the learner should know who is asking and can
   * reply to them in person.
   *
   * Refuses for anybody who is not their report, so the id in the path cannot
   * be swapped for a colleague's.
   */
  async nudge(
    scope: OrgScope,
    managerUserId: number,
    targetUserId: number,
    manager: { firstName?: string; lastName?: string; email?: string },
  ) {
    const reports = await this.repository.directReports(
      scope.organizationId,
      managerUserId,
    );
    const target = reports.find((r) => Number(r.id) === targetUserId);
    if (!target) {
      throw new NotFoundException('That person does not report to you');
    }

    const from = actorLabel(manager);
    void this.notifications.notify({
      organizationId: scope.organizationId,
      userIds: [targetUserId],
      type: 'manager_nudge',
      title: `${from} nudged you about your learning`,
      body: 'Your manager is checking in on your progress this month.',
      link: '/my-courses',
      subjectType: 'user',
      subjectId: managerUserId,
      actorName: from,
    });

    return { ok: true, nudged: `${target.first_name} ${target.last_name}` };
  }

  /**
   * The team report as a workbook, rebuilt from the same `team()` the screen
   * reads — so the file and the page can never disagree.
   */
  async teamWorkbook(
    scope: OrgScope,
    userId: number,
    manager: { firstName?: string; lastName?: string; email?: string },
  ) {
    const { team, summary } = await this.team(scope, userId);
    const generatedAt = new Date().toISOString().slice(0, 16).replace('T', ' ');

    const summaryRows: (string | number)[][] = [
      ['Team size', summary.size],
      ['Completed', summary.completed],
      ['In progress', summary.inProgress],
      ['Not started', summary.notStarted],
      ['Course completion %', summary.completionPct],
      // An em dash, not a zero: nobody tested is not the same as everybody
      // scoring nothing.
      ['Average score %', summary.avgScore ?? '—'],
      ['Hours this month', summary.hoursThisMonth],
      ['On track for hours', `${summary.onTrackForHours} of ${summary.size}`],
      ['Needs attention', summary.needsAttention],
    ];

    const rows = team.map((m) => [
      m.name,
      m.department ?? '—',
      m.jobRole ?? '—',
      m.status.replace('_', ' '),
      m.coursesAssigned,
      m.coursesCompleted,
      m.progressPct,
      m.score ?? '—',
      m.score === null ? '—' : m.passed ? 'Yes' : 'No',
      m.hoursThisMonth,
      m.hoursAllTime,
      m.lastActiveAt ? (indiaDayOf(String(m.lastActiveAt)) ?? '—') : '—',
    ]);

    const buffer = this.spreadsheets.buildTeamWorkbook({
      managerName: actorLabel(manager),
      generatedAt,
      monthlyGoal: summary.monthlyHoursGoal,
      summary: summaryRows,
      rows,
    });

    return {
      buffer,
      filename: `Team_Report_${localDay()}.xlsx`,
    };
  }

  /* ── helpers ── */

  private shortDate(iso: string): string {
    return parseTimestamp(iso).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
    });
  }
}

/**
 * Home's "next lesson" for one course: the lesson's public uuid (0046) with its
 * title, type and minutes, or null when every lesson is done.
 */
export function nextLessonOf(
  row:
    | {
        lesson_id: number;
        lesson_public_id: string | null;
        title: string | null;
        content_type: string | null;
        duration_minutes: number | null;
        resume_seconds?: number | null;
        started?: boolean | null;
      }
    | undefined,
) {
  if (!row) return null;
  const resume = Number(row.resume_seconds ?? 0);
  return {
    id: row.lesson_public_id ?? Number(row.lesson_id),
    title: row.title ?? null,
    content_type: row.content_type ?? null,
    duration_minutes: row.duration_minutes != null ? Number(row.duration_minutes) : null,
    // Video resume point in whole seconds; null when there is none to show.
    resume_seconds: resume > 0 ? Math.floor(resume) : null,
    started: Boolean(row.started) || resume > 0,
  };
}

/**
 * The sequential lesson lock, shared by the lesson read and the completion
 * write so the two can never disagree. Within a module a lesson opens once the
 * previous one is complete; a module's first lesson opens once every lesson in
 * the module before it is complete. `all` is the course's live lessons in
 * order (`lessonsWithStatus`). A lesson not in that list is left to the
 * caller's other checks.
 */
export function assertLessonUnlocked(
  all: Array<{ id: number; module_id: number; progress_status: string }>,
  lessonId: number,
  moduleId: number,
): void {
  const inModule = all.filter((l) => Number(l.module_id) === moduleId);
  const position = inModule.findIndex((l) => Number(l.id) === lessonId);

  if (position > 0) {
    if (inModule[position - 1].progress_status !== 'completed') {
      throw new ForbiddenException(
        'This lesson is locked. Complete the previous lesson first.',
      );
    }
  } else if (position === 0) {
    const moduleIds = [...new Set(all.map((l) => Number(l.module_id)))];
    const moduleIndex = moduleIds.indexOf(moduleId);
    if (moduleIndex > 0) {
      const prevId = moduleIds[moduleIndex - 1];
      const prev = all.filter((l) => Number(l.module_id) === prevId);
      const done = prev.filter((l) => l.progress_status === 'completed').length;
      if (prev.length > 0 && done < prev.length) {
        throw new ForbiddenException(
          'This lesson is locked. Complete all lessons in the previous module first.',
        );
      }
    }
  }
}

/**
 * The ids of the course's live lessons a learner may open now, by the SAME rule
 * as `assertLessonUnlocked` (it is that function, asked per lesson). The AI
 * tutor searches only these, so it can never reveal a lesson that is still
 * locked.
 */
export function unlockedLessonIds(
  all: Array<{ id: number; module_id: number; progress_status: string }>,
): number[] {
  return all
    .filter((l) => {
      try {
        assertLessonUnlocked(all, Number(l.id), Number(l.module_id));
        return true;
      } catch {
        return false;
      }
    })
    .map((l) => Number(l.id));
}

/**
 * The later of the last lesson and the first pass, as the raw timestamp so the
 * browser formats it in the learner's own day; null when neither exists. Both
 * come from Postgres in the same UTC text form, so they compare as strings.
 */
export function completedOn(
  lastLesson: string | null | undefined,
  passedAt: string | null | undefined,
): string | null {
  const stamps = [lastLesson, passedAt].filter(
    (d): d is string => typeof d === 'string' && d.length >= 10,
  );
  if (stamps.length === 0) return null;
  return stamps.sort()[stamps.length - 1];
}

/** The due-date lock summary for one `assignedCourses` row (0098). */
/** The completion facts (0108, course-complete.sql.ts) an assigned-course row carries. */
function ruleOf(row: { has_completion_rule?: unknown; completion_recorded?: unknown; course_completed_at?: unknown }) {
  return {
    hasRule: row.has_completion_rule === true,
    // Recorded, or met by the default rule in SQL (course-complete.sql.ts).
    completionRecorded:
      row.completion_recorded === true
      || (row.course_completed_at !== null && row.course_completed_at !== undefined),
  };
}

function lockSummaryOf(row: {
  overdue_locked?: boolean | null;
  ext_used?: number | null;
  ext_pending?: boolean | null;
  ext_latest_status?: string | null;
}) {
  return extensionSummary({
    locked: Boolean(row.overdue_locked),
    used: Number(row.ext_used ?? 0),
    pending: Boolean(row.ext_pending),
    latestStatus: row.ext_latest_status ?? null,
  });
}
