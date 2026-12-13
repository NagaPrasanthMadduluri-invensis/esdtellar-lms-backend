import { monthlyGoalFromYearly, yearlyGoal } from '@/common/hours-goal';
import { referenceNow } from '@/modules/learning-hours/periods';
import { Injectable } from '@nestjs/common';

import { LeaderboardService } from '@/modules/leaderboard/leaderboard.service';
import type { OrgScope } from '@/database/org-scope';

import { LearningHoursService } from '@/modules/learning-hours/learning-hours.service';

import {
  AnalyticsRepository,
  type LearnerStatsRow,
} from './analytics.repository';

/**
 * The analytics pages are pinned to a fixed reference month because the seed
 * data lives in June 2026 — a live `new Date()` would render empty charts.
 * Carried over from the legacy handlers verbatim; change it here only, and
 * only when the data stops being seed data.
 */
const REFERENCE_DATE = new Date('2026-06-15');
// The monthly goal is the organisation's yearly goal / 12 (0099, common/hours-goal.ts).
const WEEKS = ['W1', 'W2', 'W3', 'W4'] as const;

type LearnerStatus = 'completed' | 'failed' | 'in-progress' | 'not-started';

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function minutesToHours(minutes: number): number {
  return Math.round((Number(minutes) / 60) * 10) / 10;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Time spent, for a spreadsheet cell.
 *
 * "N/A" when nothing was recorded — the learner has not started, and a bare 0
 * would read as a measurement rather than an absence. Anything under an hour
 * stays in minutes; there is no value in "0h 12m".
 */
function formatTimeSpent(minutes: number): string {
  const total = Math.round(minutes);
  if (total <= 0) return 'N/A';
  if (total < 60) return `${total}m`;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

@Injectable()
export class AnalyticsService {
  private readonly thisMonth = monthKey(REFERENCE_DATE);
  private readonly lastMonth = monthKey(
    new Date(REFERENCE_DATE.getFullYear(), REFERENCE_DATE.getMonth() - 1, 1),
  );

  constructor(
    private readonly repository: AnalyticsRepository,
    private readonly hours: LearningHoursService,
    private readonly leaderboard_: LeaderboardService,
  ) {}

  /**
   * Per-learner minutes from the shared calculation.
   *
   * The admin figures used to come from this module's own SUM of
   * `lessons.duration_minutes`, which counted no SCORM time at all and no
   * measured video time — so the same learner read differently here than on
   * their own dashboard. Both sides now read LearningHoursService, and there is
   * one definition of an hour rather than two.
   */
  private async minutes(scope: OrgScope) {
    return this.hours.minutesByUser(scope);
  }

  /**
   * Shared status rule — identical across every analytics endpoint.
   *
   * COMPLETED MEANS THE COURSEWORK IS DONE, not that an assessment was passed
   * somewhere. The rule used to read `has_passed === 1 -> completed`, which
   * asked a different question from the one the label answers: a learner who
   * passed one quiz and had touched none of their other five courses counted
   * as complete, and a learner who had finished every lesson of a course
   * carrying no assessment never could. With sparse data that mostly looked
   * plausible; with eighteen months of it the donut collapsed to 90% complete
   * and stopped distinguishing anybody.
   *
   * A learner is COMPLETED when every course assigned to them is completed
   * by the ONE definition (course-complete.sql.ts): a recorded completion —
   * with or without a certificate, under any completion rule — or the default
   * rule met (§10.11: teach nothing new about what complete means).
   *
   * `failed` outranks `in-progress` deliberately. Someone who sat an
   * assessment and did not pass it needs attention now; "in progress" would
   * file them alongside people who are simply still working.
   */
  private statusOf(row: LearnerStatsRow): LearnerStatus {
    const assigned = Number(row.assigned_courses);
    const done = Number(row.completed_lessons);
    if (assigned > 0 && Number(row.completed_courses) >= assigned) return 'completed';
    if (Number(row.attempt_count) > 0 && Number(row.has_passed) !== 1) return 'failed';
    if (done > 0) return 'in-progress';
    return 'not-started';
  }

  private stats(scope: OrgScope) {
    return this.repository.learnerStats(scope, this.thisMonth, this.lastMonth);
  }

  /**
   * The four "today" figures of the dashboard headline, from the same
   * snapshot `dashboard()` reads, so a nightly record cannot disagree with
   * the tile it is the history of. The worker stores these per day
   * (`org_kpi_snapshots`, 0127) because none of them can be rebuilt later.
   */
  async headlineFigures(scope: OrgScope) {
    const { counts, total, overdueCourses } = await this.snapshot(scope);
    return {
      totalLearners: total,
      completionRate: total ? Math.round((counts.completed / total) * 100) : 0,
      inProgress: counts.inProgress,
      overdue: overdueCourses,
    };
  }

  async dashboard(scope: OrgScope) {
    const [raw, recentUsers, recentAttempts, snap, certificates] = await Promise.all([
      this.repository.dashboardCounts(scope),
      this.repository.recentUsers(scope),
      this.repository.recentAttempts(scope),
      this.snapshot(scope),
      this.repository.certificateCount(scope),
    ]);

    const {
      counts, scores, total, avgScore, deptCompletion,
      minutesByUser, activeCourses, overdueCourses,
    } = snap;

    const totalMinutes = [...minutesByUser.values()].reduce((a, m) => a + m.all, 0);
    const monthMinutes = [...minutesByUser.values()].reduce((a, m) => a + m.thisMonth, 0);
    /* The same figure at four granularities, from the SAME per-learner sum
       the month already came from — so switching the tile cannot switch
       which definition of an hour is in play (§10.4). No extra query: these
       buckets ride on a scan the dashboard was already paying for. */
    const sum = (pick: (m: (typeof minutesByUser) extends Map<number, infer V> ? V : never) => number) =>
      round1([...minutesByUser.values()].reduce((a, m) => a + pick(m), 0) / 60);
    const hoursByPeriod = {
      weekly: sum((m) => m.thisWeek),
      monthly: sum((m) => m.thisMonth),
      quarterly: sum((m) => m.thisQuarter),
      yearly: sum((m) => m.thisYear),
    };
    const passRate = scores.length
      ? Math.round((scores.filter((s) => s >= 60).length / scores.length) * 100)
      : 0;
    const compRate = total ? Math.round((counts.completed / total) * 100) : 0;

    return {
      // The original four, unchanged — the shape predates this page and other
      // callers read it.
      stats: {
        totalCourses: Number(raw.total_courses),
        totalUsers: Number(raw.total_users),
        totalAssigned: Number(raw.total_assigned),
        totalCompleted: Number(raw.total_completed),
      },
      recentUsers,
      recentAttempts,

      // The KPI strip, the donut and the engagement tiles. All from the same
      // snapshot `reports()` reads, so the two pages cannot disagree about a
      // completion rate an admin sees on both.
      headline: {
        totalLearners: total,
        activeLearners: counts.completed + counts.inProgress + counts.failed,
        assigned: Number(raw.total_assigned),
        completionRate: compRate,
        inProgress: counts.inProgress,
        overdue: overdueCourses,
      },
      engagement: {
        avgScore,
        passRate,
        totalHours: round1(totalMinutes / 60),
        avgHoursPerLearner: total ? round1(totalMinutes / 60 / total) : 0,
        hoursThisMonth: round1(monthMinutes / 60),
        hoursByPeriod,
        certificatesIssued: certificates,
        activeCourses,
      },
      statusBreakdown: [
        { status: 'Completed', value: counts.completed },
        { status: 'In Progress', value: counts.inProgress },
        { status: 'Not Started', value: counts.notStarted },
        { status: 'Failed', value: counts.failed },
      ],
      deptCompletion,
      insights: this.dashboardInsights({
        compRate, avgScore, passRate, total,
        scored: scores.length,
        hours: round1(totalMinutes / 60),
        deptCompletion,
      }),
    };
  }

  /**
   * The "key insights" panel.
   *
   * Sentences, not numbers — every one restates a figure already on the page
   * so the panel can never assert something the charts contradict. Built here
   * because the leader/laggard comparison needs the whole department list, and
   * doing it in the browser would mean shipping the reasoning to five
   * different components.
   */
  private dashboardInsights(d: {
    compRate: number;
    avgScore: number;
    passRate: number;
    total: number;
    scored: number;
    hours: number;
    deptCompletion: { dept: string; pct: number; hours_learning: number }[];
  }) {
    const out: { icon: string; text: string; tone: InsightTone }[] = [];
    out.push({
      icon: 'check',
      tone: rateTone(d.compRate),
      text: `Overall completion is ${d.compRate}% across ${d.total} learner${d.total === 1 ? '' : 's'}.`,
    });
    if (d.scored > 0) {
      out.push({
        icon: 'edit',
        // Scored on the PASS RATE rather than the average: an average of 70
        // with everybody passing is a fine place to be, and the same average
        // with a third failing is not.
        tone: rateTone(d.passRate),
        text: `Average assessment score is ${d.avgScore}% across ${d.scored} scored learner${d.scored === 1 ? '' : 's'}, with a ${d.passRate}% pass rate.`,
      });
    }
    out.push({
      icon: 'clock',
      // A raw hours total has no target, so it makes no claim.
      tone: 'neutral',
      text: `${d.hours}h of learning recorded organisation-wide.`,
    });
    if (d.deptCompletion.length >= 2) {
      const sorted = [...d.deptCompletion].sort((a, b) => b.pct - a.pct);
      const top = sorted[0];
      const bottom = sorted[sorted.length - 1];
      out.push({
        icon: 'trophy',
        // The sentence names somebody who is behind, so it is scored on
        // THEM — the leader is context, the laggard is the reason to read it.
        tone: rateTone(bottom.pct),
        text: `${top.dept} leads on completion at ${top.pct}%; ${bottom.dept} is furthest behind at ${bottom.pct}% and may need a nudge.`,
      });
    }
    return out;
  }

  /**
   * The per-learner aggregate plus everything derived from it, computed ONCE.
   *
   * `reports()` and `dashboard()` both need the same counts, the same status
   * split and the same per-department roll-up. Before this they would have
   * been two near-identical blocks, and the dashboard's completion rate would
   * eventually have disagreed with the reports page's — the same failure §10.4
   * records for learning hours, one layer up. Neither caller recomputes any of
   * it; they only choose what to return.
   */
  private async snapshot(scope: OrgScope) {
    const minutesByUser = await this.minutes(scope);
    const [rows, activeCourses, overdueCourses] = await Promise.all([
      this.stats(scope),
      this.repository.activeCourseCount(scope),
      this.repository.overdueCourseCount(scope),
    ]);

    const learners = rows.map((row) => ({
      ...row,
      status: this.statusOf(row),
      score: row.best_score !== null ? Math.round(Number(row.best_score)) : null,
    }));

    const counts = { completed: 0, inProgress: 0, notStarted: 0, failed: 0 };
    for (const learner of learners) {
      if (learner.status === 'completed') counts.completed++;
      else if (learner.status === 'failed') counts.failed++;
      else if (learner.status === 'in-progress') counts.inProgress++;
      else counts.notStarted++;
    }

    const scores = learners
      .map((learner) => learner.score)
      .filter((score): score is number => score !== null);

    const total = learners.length;
    const avgScore = scores.length
      ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
      : 0;

    const bins = [0, 0, 0, 0, 0];
    for (const score of scores) {
      if (score < 60) bins[0]++;
      else if (score < 70) bins[1]++;
      else if (score < 80) bins[2]++;
      else if (score < 90) bins[3]++;
      else bins[4]++;
    }

    const departments = [
      ...new Set(learners.map((l) => l.department).filter(Boolean)),
    ].sort() as string[];

    const deptCompletion = departments.map((dept) => {
      const members = learners.filter((l) => l.department === dept);
      const deptTotal = members.length;
      const deptCompleted = members.filter((l) => l.status === 'completed').length;
      const deptInProgress = members.filter((l) => l.status === 'in-progress').length;
      const deptScores = members
        .map((l) => l.score)
        .filter((s): s is number => s !== null);
      const totalMinutes = members.reduce(
        (sum, l) => sum + (minutesByUser.get(Number(l.id))?.all ?? 0),
        0,
      );

      return {
        dept,
        total: deptTotal,
        completed: deptCompleted,
        in_progress: deptInProgress,
        pct: deptTotal ? Math.round((deptCompleted / deptTotal) * 100) : 0,
        in_progress_pct: deptTotal
          ? Math.round((deptInProgress / deptTotal) * 100)
          : 0,
        hours_learning: minutesToHours(totalMinutes),
        avg_score: deptScores.length
          ? Math.round(deptScores.reduce((a, b) => a + b, 0) / deptScores.length)
          : null,
      };
    });

    return {
      learners,
      counts,
      scores,
      total,
      bins,
      avgScore,
      deptCompletion,
      minutesByUser,
      activeCourses,
      overdueCourses,
    };
  }

  async reports(scope: OrgScope) {
    const {
      learners, counts, scores, total, bins, avgScore,
      deptCompletion, activeCourses, overdueCourses,
    } = await this.snapshot(scope);

    return {
      stats: {
        total,
        completed: counts.completed,
        inProgress: counts.inProgress,
        notStarted: counts.notStarted,
        failed: counts.failed,
        compRate: total ? Math.round((counts.completed / total) * 100) : 0,
        avgScore,
        passRate: scores.length
          ? Math.round(
              (scores.filter((s) => s >= 60).length / scores.length) * 100,
            )
          : 0,
        activeCourses,
        overdueCourses,
      },
      statusBreakdown: [
        { status: 'Completed', value: counts.completed },
        { status: 'In Progress', value: counts.inProgress },
        { status: 'Not Started', value: counts.notStarted },
        { status: 'Failed', value: counts.failed },
      ],
      scoreBins: [
        { range: 'Below 60', count: bins[0] },
        { range: '60–69', count: bins[1] },
        { range: '70–79', count: bins[2] },
        { range: '80–89', count: bins[3] },
        { range: '90–100', count: bins[4] },
      ],
      deptCompletion,
      topScorers: learners
        .filter((l) => l.score !== null)
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
        .slice(0, 5)
        .map((l) => ({
          id: l.id,
          name: `${l.first_name} ${l.last_name}`,
          score: l.score,
          department: l.department,
          job_role: l.job_role ?? null,
          location: l.location ?? null,
        })),
      needsAttention: learners
        .filter((l) => l.status === 'not-started')
        .map((l) => ({
          id: l.id,
          name: `${l.first_name} ${l.last_name}`,
          department: l.department,
          job_role: l.job_role ?? null,
          location: l.location ?? null,
        })),
    };
  }

  async departments(scope: OrgScope) {
    const rows = await this.stats(scope);

    const names = [
      ...new Set(rows.map((r) => r.department).filter(Boolean)),
    ].sort() as string[];

    return {
      departments: names.map((dept) => {
        const members = rows.filter((r) => r.department === dept);
        let completed = 0;
        let inProgress = 0;
        let notStarted = 0;
        let failed = 0;
        const scores: number[] = [];

        for (const member of members) {
          const status = this.statusOf(member);
          if (status === 'completed') {
            completed++;
            if (member.best_score !== null) scores.push(Number(member.best_score));
          } else if (status === 'failed') {
            failed++;
            if (member.best_score !== null) scores.push(Number(member.best_score));
          } else if (status === 'in-progress') {
            inProgress++;
          } else {
            notStarted++;
          }
        }

        const total = members.length;
        return {
          dept,
          total,
          completed,
          in_progress: inProgress,
          not_started: notStarted,
          failed,
          avg_score: scores.length
            ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
            : null,
          completion_pct: total ? Math.round((completed / total) * 100) : 0,
        };
      }),
    };
  }

  /**
   * Admin standings.
   *
   * Ranked by the SAME points calculation the learner board uses — previously
   * this blended completion and hours 60/40, so the two boards could disagree
   * about who was first. Hours and completion are still shown as columns,
   * because they are useful to an admin, but they no longer decide the order.
   */
  async leaderboard(scope: OrgScope) {
    const [{ entries, ranked: standings, recognition, hiddenCount, scoring }, statRows, minutesByUser, details] =
      await Promise.all([
        this.leaderboard_.standings(scope),
        this.stats(scope),
        this.minutes(scope),
        this.leaderboard_.adminDetails(scope),
      ]);

    const statsById = new Map(statRows.map((r) => [Number(r.id), r]));
    // The admin-only figures (2026-12-08, v2 admin board): streak, quarter
    // points, the last 7 days' gain per period, courses per period, badges.
    const extra = (id: number) => {
      const d = details.get(id);
      return {
        streak: d?.streak ?? 0,
        quarterPoints: d?.quarterPoints ?? 0,
        weekGain: d?.weekGain ?? { all: 0, month: 0, quarter: 0 },
        coursesCompleted: d?.coursesCompleted ?? { all: 0, month: 0, quarter: 0 },
        badgeList: d?.badgeList ?? [],
      };
    };

    // Order and rank already carry the owner's rule (top 3 by points, the rest
    // by completion — §10.5). `completionPct` comes from the standings so the
    // column shown is exactly the one the rank is based on.
    const ranked = standings.map((entry) => {
      const row = statsById.get(entry.id);

      return {
        id: entry.id,
        name: entry.name,
        dept: entry.dept,
        job_role: row?.job_role ?? null,
        location: row?.location ?? null,
        rank: entry.rank,
        // `score` stays the field the SCORE column bars on — it is points.
        score: entry.points,
        points: entry.points,
        // `allTimePoints` + `lastEarnedAt` let the admin client re-derive the
        // SAME hybrid within a department filter as the learner board does
        // (§10.5), so the two boards never diverge.
        allTimePoints: entry.points,
        lastEarnedAt: entry.lastEarnedAt,
        monthPoints: entry.monthPoints,
        badges: entry.badges,
        attempts: entry.attempts,
        avgScore: entry.avgScore,
        thisMonth: minutesToHours(minutesByUser.get(entry.id)?.thisMonth ?? 0),
        allTime: minutesToHours(minutesByUser.get(entry.id)?.all ?? 0),
        completionPct: entry.completionPct,
        assessScore: Number(row?.best_score ?? 0),
        ...extra(entry.id),
      };
    });

    // Learners who opted out (0064): not ranked, but an admin sees them, flagged.
    const optedOut = entries
      .filter((entry) => entry.hidden)
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        dept: entry.dept,
        optedOut: true,
        points: entry.points,
        allTimePoints: entry.points,
        monthPoints: entry.monthPoints,
        badges: entry.badges,
        completionPct: entry.completionPct,
        thisMonth: minutesToHours(minutesByUser.get(entry.id)?.thisMonth ?? 0),
        allTime: minutesToHours(minutesByUser.get(entry.id)?.all ?? 0),
        ...extra(entry.id),
      }));

    const totalLearners = ranked.length;

    return {
      stats: {
        totalLearners,
        avgHours: totalLearners
          ? round1(ranked.reduce((sum, l) => sum + l.thisMonth, 0) / totalLearners)
          : 0,
        avgCompletion: totalLearners
          ? Math.round(
              ranked.reduce((sum, l) => sum + l.completionPct, 0) / totalLearners,
            )
          : 0,
        topName: ranked[0]?.name ?? '',
        topDept: ranked[0]?.dept ?? '',
      },
      recognition,
      learners: ranked,
      // Learners who opted out of leaderboards (0064) are not ranked here
      // either. The page states the count so the board is not mistaken for
      // the full headcount. Their records stay in every other admin view.
      hiddenCount,
      optedOut,
      // The admin board keeps REAL totals even while points are paused for
      // learners; this lets the page say so (0095).
      scoring: { paused: scoring.paused, locked: scoring.locked, version: scoring.version },
    };
  }

  /** The admin board's Recent achievements: the latest 6 real events. */
  async leaderboardFeed(scope: OrgScope) {
    return { achievements: await this.leaderboard_.recentAchievements(scope, 6) };
  }

  async learningHours(scope: OrgScope) {
    const [rows, weeklyRaw, enrollmentRows, completionRows, minutesByUser, storedGoal] =
      await Promise.all([
      this.stats(scope),
      this.repository.weeklyHoursByDepartment(scope, this.thisMonth),
      this.repository.weeklyEnrollments(scope, this.thisMonth),
      this.repository.weeklyCompletions(scope, this.thisMonth),
      this.minutes(scope),
      this.repository.yearlyHoursGoal(scope.organizationId),
    ]);
    const MONTHLY_GOAL_HOURS = monthlyGoalFromYearly(storedGoal);

    const learners = rows
      .map((row) => {
        const mine = minutesByUser.get(Number(row.id));
        const thisMonth = minutesToHours(mine?.thisMonth ?? 0);
        const progressPct = Math.min(
          MONTHLY_GOAL_HOURS > 0 ? Math.round((thisMonth / MONTHLY_GOAL_HOURS) * 100) : 0,
          150,
        );

        return {
          id: row.id,
          name: `${row.first_name} ${row.last_name}`,
          dept: row.department,
          job_role: row.job_role ?? null,
          location: row.location ?? null,
          thisMonth,
          lastMonth: minutesToHours(mine?.lastMonth ?? 0),
          goal: MONTHLY_GOAL_HOURS,
          progressPct,
          allTime: minutesToHours(mine?.all ?? 0),
          status:
            progressPct >= 100 ? 'On Track' : progressPct >= 60 ? 'Close' : 'Behind',
        };
      })
      .sort((a, b) => b.thisMonth - a.thisMonth);

    const deptNames = [
      ...new Set(learners.map((l) => l.dept).filter(Boolean)),
    ].sort() as string[];

    const departments = deptNames.map((dept) => {
      const members = learners.filter((l) => l.dept === dept);
      const totalHours = round1(
        members.reduce((sum, l) => sum + l.thisMonth, 0),
      );
      return {
        dept,
        totalHours,
        learners: members.length,
        avgHours: members.length ? round1(totalHours / members.length) : 0,
        onTrack: members.filter((l) => l.status === 'On Track').length,
      };
    });

    const trendByWeek = new Map<string, Record<string, string | number>>();
    for (const row of weeklyRaw) {
      const entry = trendByWeek.get(row.week) ?? { week: row.week };
      entry[row.dept] = Number(row.hrs);
      trendByWeek.set(row.week, entry);
    }

    const activity = new Map(
      WEEKS.map((week) => [
        week as string,
        { week, Enrollments: 0, Completions: 0 },
      ]),
    );
    for (const row of enrollmentRows) {
      const entry = activity.get(row.week);
      if (entry) entry.Enrollments = Number(row.cnt);
    }
    for (const row of completionRows) {
      const entry = activity.get(row.week);
      if (entry) entry.Completions = Number(row.cnt);
    }

    const totalHours = round1(
      learners.reduce((sum, l) => sum + l.thisMonth, 0),
    );

    return {
      goal: {
        monthly: MONTHLY_GOAL_HOURS,
        yearly: yearlyGoal(storedGoal),
        year: referenceNow().getFullYear(),
      },
      stats: {
        totalHours,
        avgPerLearner: learners.length
          ? round1(totalHours / learners.length)
          : 0,
        onTrack: learners.filter((l) => l.status === 'On Track').length,
        behindGoal: learners.filter((l) => l.status === 'Behind').length,
      },
      departments,
      weeklyTrend: WEEKS.map((week) => trendByWeek.get(week) ?? { week }),
      weeklyActivity: WEEKS.map((week) => activity.get(week)),
      learners,
    };
  }

  /** Row data for the four export sheets. */
  async exportRows(scope: OrgScope) {
    const [rows, courseRows, topScorers, courseMinutes] = await Promise.all([
      this.stats(scope),
      this.repository.courseProgressPerLearner(scope),
      this.repository.topScorers(scope, 20),
      // "Time Spent" was a literal em dash on every row. It comes from the same
      // calculation as every other hours figure, so the report agrees with the
      // dashboards instead of inventing a fourth number.
      this.hours.minutesByUserAndCourse(scope),
    ]);

    const byLearner = new Map<number, typeof courseRows>();
    for (const row of courseRows) {
      const key = Number(row.user_id);
      const list = byLearner.get(key);
      if (list) list.push(row);
      else byLearner.set(key, [row]);
    }

    const progressRows: (string | number | null)[][] = [];
    const assignRows: (string | number | null)[][] = [];
    let seq = 1;

    for (const learner of rows) {
      const employeeId = `EDS-${String(learner.id).padStart(3, '0')}`;
      const fullName = `${learner.first_name} ${learner.last_name}`;
      const dept = learner.department || '—';
      const courses = byLearner.get(Number(learner.id)) ?? [];

      if (courses.length === 0) {
        progressRows.push([seq++, employeeId, fullName, dept, '—', learner.email,
          '—', '—', '—', 'Not Started', 0, 'N/A', 'N/A', 'N/A']);
        assignRows.push([employeeId, fullName, dept, '—', '—', '—', '—', 'Not Started', '—']);
        continue;
      }

      for (const course of courses) {
        const total = Number(course.total_lessons);
        const completed = Number(course.completed_lessons);
        const progress = total > 0 ? Math.round((completed / total) * 100) : 0;
        const attemptCount = Number(course.attempt_count);
        const hasPassed = Number(course.has_passed) === 1;

        // Completed by the one definition (course-complete.sql.ts), so a
        // course with its certificate off or a custom rule reads Completed.
        let status: string;
        if (course.is_complete === true) status = 'Completed';
        else if (attemptCount > 0 && !hasPassed) status = 'Failed';
        else if (completed > 0 || attemptCount > 0) status = 'In Progress';
        else status = 'Not Started';

        const assignedDate = this.formatDate(course.assigned_at);

        progressRows.push([
          seq++, employeeId, fullName, dept, '—', learner.email,
          course.course_name, assignedDate, '—', status, progress,
          // "N/A" rather than an em dash, so the two assessment columns agree
          // with each other about what "no attempt yet" looks like.
          course.best_score !== null ? Number(course.best_score) : 'N/A',
          attemptCount === 0 ? 'N/A' : hasPassed ? 'Pass ✓' : 'Fail ✗',
          formatTimeSpent(
            courseMinutes.get(`${learner.id}:${course.course_id}`) ?? 0,
          ),
        ]);

        assignRows.push([
          employeeId, fullName, dept, '—', course.course_name,
          assignedDate, '—', status, '—',
        ]);
      }
    }

    /* Department sheet, plus an organisation total row. */
    const deptNames = [
      ...new Set(rows.map((r) => r.department).filter(Boolean)),
    ].sort() as string[];

    const deptRows: (string | number | null)[][] = [];
    let orgTotal = 0;
    let orgCompleted = 0;
    let orgInProgress = 0;
    let orgOther = 0;
    let orgScoreSum = 0;
    let orgScoreCount = 0;

    for (const dept of deptNames) {
      const members = rows.filter((r) => r.department === dept);
      let completed = 0;
      let inProgress = 0;
      let other = 0;
      let scoreSum = 0;
      let scoreCount = 0;

      for (const member of members) {
        const status = this.statusOf(member);
        if (status === 'completed') {
          completed++;
          if (member.best_score !== null) {
            scoreSum += Number(member.best_score);
            scoreCount++;
          }
        } else if (status === 'in-progress') inProgress++;
        else other++;
      }

      const total = members.length;
      deptRows.push([
        dept, '—', total, completed, inProgress, other,
        total > 0 ? Number(((completed / total) * 100).toFixed(1)) : 0,
        scoreCount > 0 ? Number((scoreSum / scoreCount).toFixed(1)) : '—',
      ]);

      orgTotal += total;
      orgCompleted += completed;
      orgInProgress += inProgress;
      orgOther += other;
      orgScoreSum += scoreSum;
      orgScoreCount += scoreCount;
    }

    deptRows.push([
      'ORGANISATION TOTAL', null, orgTotal, orgCompleted, orgInProgress, orgOther,
      orgTotal > 0 ? Number(((orgCompleted / orgTotal) * 100).toFixed(1)) : 0,
      orgScoreCount > 0 ? Number((orgScoreSum / orgScoreCount).toFixed(1)) : '—',
    ]);

    const medals = ['🥇', '🥈', '🥉'];
    const leaderRows = topScorers.map((scorer, index) => [
      index < 3 ? medals[index] : String(index + 1),
      `EDS-${String(scorer.id).padStart(3, '0')}`,
      `${scorer.first_name} ${scorer.last_name}`,
      scorer.department || '—',
      Number(scorer.best_score),
      this.grade(Number(scorer.best_score)),
    ]);

    return { progressRows, deptRows, leaderRows, assignRows };
  }

  private formatDate(iso: string | null): string {
    if (!iso) return '—';
    return new Date(iso).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  }

  private grade(score: number | null): string {
    if (score === null) return '—';
    if (score >= 90) return 'A+';
    if (score >= 80) return 'A';
    if (score >= 70) return 'B';
    if (score >= 60) return 'C';
    return 'F';
  }
}

/**
 * How an insight READS — good news, a warning, or something that needs
 * doing. Sent with the sentence because the tone depends on what the
 * sentence says, which only the place that wrote it knows: "hours fell 40%"
 * and "hours grew 40%" are the same shape and opposite news.
 *
 * `neutral` is the default and the commonest. A panel where every card is
 * coloured is a panel with no emphasis at all — the point is that the one
 * needing attention stands out from the four that do not.
 */
export type InsightTone = 'good' | 'warn' | 'bad' | 'neutral';

/** Higher is better: the shared 75 / 50 bands, matching `metricTone` in the browser. */
function rateTone(pct: number): InsightTone {
  if (pct >= 75) return 'good';
  if (pct >= 50) return 'warn';
  return 'bad';
}
