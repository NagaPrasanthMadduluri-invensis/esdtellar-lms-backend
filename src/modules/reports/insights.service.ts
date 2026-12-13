import { Injectable } from '@nestjs/common';

import { NotFoundException } from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';
import { kpiSeries } from '@/modules/kpi-snapshots/kpi-series';
import { OrgOptionsService } from '@/modules/org-options/org-options.service';
import { LearningHoursService } from '@/modules/learning-hours/learning-hours.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';

import {
  InsightsRepository,
  type AudienceFilter,
  type CompletionFilterRow,
  type TruncUnit,
} from './insights.repository';
import type { InsightTone } from './analytics.service';
import { CompetenciesService } from '@/modules/competencies/competencies.service';
import {
  buildPeriods,
  foldByPeriod,
  reportWindow,
  previousReportWindow,
  REPORT_WINDOWS,
  type ReportWindow,
  type Granularity,
  type Period,
} from './periods.util';
import { indiaDayOf, localDay } from '@/tz';

/** One rendered report: KPIs above, a chart beside them, a table below. */
export interface BuiltReport {
  key: string;
  title: string;
  kpis: { label: string; value: string }[];
  columns: string[];
  rows: (string | number)[][];
  /** Omitted when the report has nothing worth plotting. */
  chart?: { labels: string[]; data: number[]; axisLabel: string };
  /** True when `rows` was truncated — the UI says so rather than lying. */
  truncated?: boolean;
  totalRows: number;
  /**
   * The same KPIs for the period before (2026-12-11): the calendar month,
   * quarter or year before, or as many days just before a custom range.
   * Absent for all time.
   */
  previous?: {
    range: { from: string; to: string };
    label: string;
    kpis: { label: string; value: string }[];
    /** The breakdown rows for the period before, when there is a breakdown. */
    breakdown?: (string | number)[][];
  };
  /**
   * The section's figures per department / location / job level / job role
   * (Group report "Break down by", 2026-12-11). One row per value, "Not set"
   * for people without one, and `total` for everyone in the section. Absent
   * when no breakdown was asked for, and for Trainer delivery, which is
   * already one row per trainer.
   */
  breakdown?: { by: string; label: string; columns: string[]; rows: (string | number)[][]; total: (string | number)[] };
}

/** What a Group report can be broken down by: the learner attributes the filters use. */
export const GROUP_BY = [
  { key: 'department', label: 'Department' },
  { key: 'location', label: 'Location' },
  { key: 'job_level', label: 'Job level' },
  { key: 'job_role', label: 'Job role' },
] as const;

export type GroupByKey = (typeof GROUP_BY)[number]['key'];

type Attributes = { department: string | null; location: string | null; job_level: string | null; job_role: string | null };

/** The people behind a section's figures, and those behind its average score. */
export interface ReportContributors {
  people: (Attributes & { user_id: number })[];
  scored: (Attributes & { user_id: number })[];
}

/** Splits rows by one learner attribute, groups in name order and "Not set" last. */
function splitBy<T extends Attributes>(items: T[], by: GroupByKey): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = item[by]?.trim() || 'Not set';
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === 'Not set' ? 1 : b === 'Not set' ? -1 : a.localeCompare(b)));
}

/** A breakdown: one row per group from `figures`, plus the same figures for everyone. */
function breakdownOf<T extends Attributes>(
  by: GroupByKey,
  items: T[],
  columns: string[],
  figures: (rows: T[]) => (string | number)[],
): NonNullable<BuiltReport['breakdown']> {
  const label = GROUP_BY.find((g) => g.key === by)!.label;
  return {
    by,
    label,
    columns: [label, ...columns],
    rows: splitBy(items, by).map(([name, rows]) => [name, ...figures(rows)]),
    total: ['All', ...figures(items)],
  };
}

/** A window's dates for a response; all time has none. */
function rangeOf(w: ReportWindow): { from: string; to: string } | null {
  return w.key === 'all' ? null : { from: w.from, to: w.to };
}

/**
 * The report catalogue.
 *
 * FIVE, not the eight the reference mock offers. The three left out are left
 * out because nothing backs them, and a report type that always returns an
 * empty table is the screen-that-lies failure §5.2.1 exists to prevent:
 *
 *   Learning Path Progress   `journeys` is empty — the feature shipped, the
 *                            content has not been authored yet.
 *   Certificates Issued      backed now (the history seed issues them), but
 *                            folded into Course Completion rather than given
 *                            its own type, since every certificate here
 *                            follows a completion already in that report.
 *   Enrolments self/assigned there is no self-enrolment in this product. Every
 *                            assignment is made by an admin, so the split
 *                            would be 100%/0% by construction.
 *
 * When journeys carry data or self-enrolment exists, the type is added here
 * and its builder beside it — the same one-change rule the permission
 * catalogue follows.
 */
export const REPORT_TYPES = [
  { key: 'completion', label: 'Course Completion' },
  { key: 'hours', label: 'Learning Hours' },
  { key: 'assessment', label: 'Assessment Results' },
  { key: 'attendance', label: 'Session Attendance' },
  { key: 'trainer', label: 'Trainer Delivery' },
] as const;

export type ReportTypeKey = (typeof REPORT_TYPES)[number]['key'];

/** Dimensions a Comparison can put side by side. */
export const COMPARISON_DIMENSIONS = [
  { key: 'department', label: 'Departments' },
  { key: 'location', label: 'Locations' },
  { key: 'jobLevel', label: 'Job levels' },
  { key: 'jobRole', label: 'Job roles' },
  { key: 'individual', label: 'Individuals' },
] as const;

/** Metrics a Comparison can measure those dimensions on. */
export const COMPARISON_METRICS = [
  { key: 'completion', label: 'Course completion', unit: '%' },
  { key: 'hours', label: 'Learning hours', unit: 'h' },
  { key: 'enrolments', label: 'Enrolments', unit: '' },
  { key: 'score', label: 'Assessment results', unit: '%' },
  { key: 'certificates', label: 'Certificates issued', unit: '' },
] as const;

/**
 * Rows returned per report section.
 *
 * §7.6 says paginate anything unbounded, and a completion report over a large
 * tenant is exactly that. The cap is applied AFTER the KPIs are computed, so
 * the summary always describes the whole result and only the table is
 * shortened — a truncated table beside a truncated total would be wrong twice.
 */
const ROW_CAP = 500;

/** How stale a partly-finished course must be to count as needing a nudge. */
const STALE_DAYS = 14;

export interface ReportSpec {
  types: ReportTypeKey[];
  window: string;
  /** Set with `window: "custom"`, already checked by the controller. */
  range?: { from: string; to: string } | null;
  filter: AudienceFilter;
  userId?: number;
  /** Group report only: also show each section per department, location, job level or job role. */
  groupBy?: GroupByKey | null;
}

export interface ComparisonSpec {
  dimension: string;
  items: string[];
  metrics: string[];
  window: string;
  range?: { from: string; to: string } | null;
}

@Injectable()
export class InsightsService {
  constructor(
    private readonly repository: InsightsRepository,
    /**
     * Hours come from here and nowhere else (§10.4). This service never sums a
     * duration_minutes of its own — every figure below that is measured in
     * hours traces back to `lessonSource`.
     */
    private readonly hours: LearningHoursService,
    /** Branch locations and job levels, per tenant (`0031`). */
    private readonly orgOptions: OrgOptionsService,
    /** The Action Required panel's Nudge button sends through here (§10.30). */
    private readonly notifications: NotificationsService,
    /** Gained skills for the Individual report (2026-12-01). */
    private readonly competencies: CompetenciesService,
  ) {}

  // ═══════════════════════════ ANALYTICS ═══════════════════════════════

  async analytics(scope: OrgScope, granularity: Granularity, fullHistory = false) {
    const [extent, kpiRows] = await Promise.all([
      this.repository.activityExtent(scope),
      this.repository.kpiSnapshots(scope),
    ]);
    /* A nightly record is a reading of the org too: the axis reaches the last
       one even when nobody learned since, so the latest level is on it. */
    const lastKpi = kpiRows.at(-1)?.day ?? null;
    const last = [extent.last, lastKpi].filter((d): d is string => !!d).sort().at(-1) ?? null;
    const periods = buildPeriods(granularity, extent.first ?? lastKpi, last, undefined, fullHistory);
    /* WEEKS ARE QUERIED AT THEIR OWN UNIT. Every coarser granularity folds
       monthly rows — one query shape, and a quarter that cannot disagree
       with the sum of its own months (§10.12). A week straddles two months,
       so it is the one axis that has to be bucketed in SQL at its own
       `date_trunc`. Everything downstream is unchanged: `foldByPeriod` keys
       off `Period.keys`, which is week starts here and month keys there. */
    const unit: TruncUnit = granularity === 'weekly' ? 'week' : 'month';

    const [
      minutesRows,
      modeRows,
      deptMinutes,
      enrollments,
      completions,
      flow,
      certificates,
      learners,
      learnerMinutes,
    ] = await Promise.all([
      this.hours.minutesByPeriod(scope, unit),
      this.hours.minutesByPeriodAndMode(scope, unit),
      this.hours.minutesByDepartment(scope),
      this.repository.enrollmentsByPeriod(scope, unit),
      this.repository.courseCompletionsByPeriod(scope, unit),
      this.repository.learnerFlowByPeriod(scope, unit),
      this.repository.certificatesByPeriod(scope, unit),
      this.repository.learnerEngagement(scope),
      this.hours.minutesByUser(scope),
    ]);

    const hoursSeries = this.fold(periods, minutesRows, (r) => Number(r.minutes) / 60);
    const enrollSeries = this.fold(periods, enrollments, (r) => Number(r.n));
    const completeSeries = this.fold(periods, completions, (r) => Number(r.n));
    const joinedSeries = this.fold(periods, flow, (r) => Number(r.joined));
    const activeSeries = this.fold(periods, flow, (r) => Number(r.active));
    const certSeries = this.fold(periods, certificates, (r) => Number(r.n));

    // Mode of learning — one folded series per mode, zero-filled so the
    // stacked bars line up even where a mode was unused in a period.
    const modeNames = [...new Set(modeRows.map((r) => r.mode))].sort();
    const modeSeries = modeNames.map((mode) => ({
      mode,
      data: periods.map(
        (p) =>
          this.fold(
            periods,
            modeRows.filter((r) => r.mode === mode),
            (r) => Number(r.minutes) / 60,
          ).get(p.key) ?? 0,
      ),
    }));

    // Type of learning is the same minutes re-bucketed: a session is
    // instructor-led, everything else is self-paced. Derived from the mode
    // split rather than queried again, so the two charts always agree.
    const instructorLed = new Set(['ILT', 'VILT']);
    const typeSeries = ['Self-paced', 'Instructor-led'].map((type) => ({
      type,
      data: periods.map((_, i) =>
        modeSeries
          .filter((m) =>
            type === 'Instructor-led' ? instructorLed.has(m.mode) : !instructorLed.has(m.mode),
          )
          .reduce((a, m) => a + (m.data[i] ?? 0), 0),
      ),
    }));

    const totalMinutes = minutesRows.reduce((a, r) => a + Number(r.minutes), 0);
    const activeLearners = learners.length;
    const topDept = deptMinutes[0] ?? null;

    return {
      granularity,
      periods: periods.map((p) => ({ key: p.key, label: p.label })),
      /**
       * Whether the axis is long enough to read as a trend. Two points are a
       * line segment, not a trend, and a page that draws one anyway invites a
       * conclusion the data cannot support — so the UI shows a note instead.
       */
      sufficient: periods.filter((p) => (hoursSeries.get(p.key) ?? 0) > 0).length >= 3,
      engagement: {
        totalHours: round1(totalMinutes / 60),
        avgPerLearner: activeLearners ? round1(totalMinutes / 60 / activeLearners) : 0,
        topDepartment: topDept
          ? { name: topDept.department, hours: round1(Number(topDept.minutes) / 60) }
          : null,
      },
      series: {
        hours: this.series(periods, hoursSeries),
        enrollments: this.series(periods, enrollSeries),
        completions: this.series(periods, completeSeries),
        learnersJoined: this.series(periods, joinedSeries),
        learnersActive: this.series(periods, activeSeries),
        certificates: this.series(periods, certSeries),
        /* Levels, not counts: each period's last nightly record (0127), null
           where none was stored yet. History starts the day the worker first
           ran; nothing earlier can be rebuilt. */
        ...kpiSeries(periods, kpiRows, granularity),
        modes: modeSeries.map((m) => ({ name: m.mode, data: m.data.map(round1) })),
        types: typeSeries.map((t) => ({ name: t.type, data: t.data.map(round1) })),
      },
      departmentEngagement: deptMinutes.map((d) => ({
        department: d.department,
        learners: Number(d.learners),
        hours: round1(Number(d.minutes) / 60),
      })),
      learnerEngagement: learners
        .map((l) => {
          const m = learnerMinutes.get(Number(l.id));
          return {
            id: l.id,
            name: `${l.first_name} ${l.last_name}`,
            department: l.department,
            job_level: l.job_level,
            location: l.location,
            thisMonthHours: round1((m?.thisMonth ?? 0) / 60),
            allTimeHours: round1((m?.all ?? 0) / 60),
          };
        })
        .sort((a, b) => b.allTimeHours - a.allTimeHours),
      insights: this.analyticsInsights(
        periods,
        hoursSeries,
        completeSeries,
        joinedSeries,
        deptMinutes,
        modeSeries,
      ),
    };
  }

  /**
   * Departments and learners for one period (v2 brief
   * `2026-12-10-admin-analytics-breakdown.md`). Every active learner is
   * listed, with zeros when they did nothing: that is what an admin looks for.
   *
   * `others` is the learning time of people who are not listed (deactivated
   * learners, admins). The trend counts them, so without it the departments
   * of an old period would fall short of the trend with no explanation.
   */
  async breakdown(scope: OrgScope, range: { from: string; to: string }) {
    const [learners, minutes, activity] = await Promise.all([
      this.repository.learnerEngagement(scope),
      this.hours.minutesAndDaysByUserInWindow(scope, range.from, range.to),
      this.repository.learnerActivityInWindow(scope, range),
    ]);
    const byUser = new Map(activity.map((a) => [Number(a.user_id), a]));
    const rows = learners.map((l) => {
      const id = Number(l.id);
      const m = minutes.get(id);
      const a = byUser.get(id);
      minutes.delete(id);
      return {
        minutes: m?.minutes ?? 0,
        row: {
          id,
          name: `${l.first_name} ${l.last_name}`,
          department: l.department?.trim() || null,
          job_level: l.job_level,
          location: l.location,
          hours: round1((m?.minutes ?? 0) / 60),
          activeDays: m?.activeDays ?? 0,
          enrolments: Number(a?.enrolments ?? 0),
          completions: Number(a?.completions ?? 0),
          notPassed: Number(a?.not_passed ?? 0),
          avgScore: a?.avg_score == null ? null : Math.round(Number(a.avg_score)),
          lastActiveAt: a?.last_active_at ?? null,
        },
      };
    });

    const groups = new Map<string | null, typeof rows>();
    for (const r of rows) groups.set(r.row.department, [...(groups.get(r.row.department) ?? []), r]);
    const sum = (list: typeof rows, pick: (r: (typeof rows)[number]) => number) =>
      list.reduce((n, r) => n + pick(r), 0);
    const left = [...minutes.values()].filter((m) => m.minutes > 0);

    return {
      ...range,
      departments: [...groups.entries()]
        .map(([department, list]) => {
          const scores = list.map((r) => r.row.avgScore).filter((s): s is number => s !== null);
          return {
            department,
            learners: list.length,
            activeLearners: list.filter((r) => r.row.activeDays > 0).length,
            hours: round1(sum(list, (r) => r.minutes) / 60),
            activeDays: sum(list, (r) => r.row.activeDays),
            enrolments: sum(list, (r) => r.row.enrolments),
            completions: sum(list, (r) => r.row.completions),
            notPassed: sum(list, (r) => r.row.notPassed),
            avgScore: scores.length ? Math.round(scores.reduce((x, y) => x + y, 0) / scores.length) : null,
          };
        })
        .sort((x, y) => y.hours - x.hours || String(x.department).localeCompare(String(y.department))),
      learners: rows.map((r) => r.row),
      others: { people: left.length, hours: round1(left.reduce((n, m) => n + m.minutes, 0) / 60) },
      notAvailable: {},
    };
  }

  /**
   * The narrative panel.
   *
   * Every sentence is derived from a number already on the page, so the panel
   * can never claim something the charts below it contradict. It is written
   * here rather than in the UI because the comparison it makes — this period
   * against the one before — needs the unrounded series.
   */
  private analyticsInsights(
    periods: Period[],
    hours: Map<string, number>,
    completions: Map<string, number>,
    joined: Map<string, number>,
    deptMinutes: { department: string; minutes: number; learners: number }[],
    modes: { mode: string; data: number[] }[],
  ) {
    const out: { icon: string; text: string; tone: InsightTone }[] = [];
    if (periods.length === 0) return out;

    const last = periods[periods.length - 1];
    const prev = periods[periods.length - 2];

    if (prev) {
      const a = hours.get(prev.key) ?? 0;
      const b = hours.get(last.key) ?? 0;
      if (a > 0) {
        const delta = Math.round(((b - a) / a) * 100);
        out.push({
          icon: 'clock',
          /* The same sentence shape carries opposite news, which is exactly
             why the tone is decided here and not in the browser. A fall of
             more than a quarter is worth somebody's attention; a smaller
             one is period-to-period noise. */
          tone: delta >= 0 ? 'good' : delta <= -25 ? 'bad' : 'warn',
          text: `Learning hours ${delta >= 0 ? 'grew' : 'fell'} ${Math.abs(delta)}% from ${prev.label} to ${last.label} (${round1(b)}h).`,
        });
      }
      const ca = completions.get(prev.key) ?? 0;
      const cb = completions.get(last.key) ?? 0;
      out.push({
        icon: 'check',
        tone: cb > ca ? 'good' : cb === ca ? 'neutral' : cb === 0 ? 'bad' : 'warn',
        text: `${cb} course completion${cb === 1 ? '' : 's'} in ${last.label}, against ${ca} in ${prev.label}.`,
      });
    }

    if (deptMinutes.length >= 2) {
      const top = deptMinutes[0];
      const bottom = deptMinutes[deptMinutes.length - 1];
      out.push({
        icon: 'trophy',
        // Names somebody who is behind and says they may need a nudge —
        // that is a prompt, not a celebration.
        tone: 'warn',
        text: `${top.department} leads on engagement at ${round1(Number(top.minutes) / 60)}h; ${bottom.department} is furthest behind and may need a nudge.`,
      });
    }

    // Fastest-growing mode, first half of the axis against the second.
    const half = Math.floor(periods.length / 2);
    if (half >= 1 && modes.length > 0) {
      let best: { mode: string; growth: number } | null = null;
      for (const m of modes) {
        const early = m.data.slice(0, half).reduce((a, v) => a + v, 0);
        const late = m.data.slice(half).reduce((a, v) => a + v, 0);
        if (early <= 0) continue;
        const growth = Math.round(((late - early) / early) * 100);
        if (!best || growth > best.growth) best = { mode: m.mode, growth };
      }
      if (best && best.growth > 0) {
        out.push({
          icon: 'trend',
          tone: 'good',
          text: `${best.mode} is the fastest-growing mode of learning across the period (+${best.growth}%).`,
        });
      }
    }

    const totalJoined = [...joined.values()].reduce((a, v) => a + v, 0);
    if (totalJoined > 0) {
      out.push({
        icon: 'user',
        tone: 'neutral',
        text: `${totalJoined} learner${totalJoined === 1 ? '' : 's'} onboarded over this period.`,
      });
    }
    return out;
  }

  private fold<T>(periods: Period[], rows: T[], value: (r: T) => number) {
    return foldByPeriod(
      periods,
      rows.map((r) => ({
        period: String((r as unknown as { period: string }).period),
        value: value(r),
      })),
    );
  }

  private series(periods: Period[], folded: Map<string, number>): number[] {
    return periods.map((p) => round1(folded.get(p.key) ?? 0));
  }

  // ═══════════════════════════ REPORTS ═════════════════════════════════

  /** Everything the builder's controls need, with the live filter values. */
  async reportOptions(scope: OrgScope) {
    const [rows, learners, options] = await Promise.all([
      this.repository.filterOptions(scope),
      this.repository.learnersFiltered(scope, {}),
      this.orgOptions.forScope(scope),
    ]);
    const of = (kind: string) => rows.filter((r) => r.kind === kind).map((r) => r.value);
    return {
      types: REPORT_TYPES.map((t) => ({ ...t })),
      windows: REPORT_WINDOWS.map((w) => ({ ...w })),
      dimensions: COMPARISON_DIMENSIONS.map((d) => ({ ...d })),
      groupBy: GROUP_BY.map((g) => ({ ...g })),
      metrics: COMPARISON_METRICS.map((m) => ({ ...m })),
      filters: {
        departments: of('department'),
        // The two curated lists are offered in FULL, not only the values
        // currently in use: an admin filtering for a branch with nobody in it
        // should see an empty report, which is an answer, rather than find the
        // option missing and wonder whether the filter is broken.
        //
        // They come from THIS organization's own lists now rather than a
        // constant (`0031`), so a tenant in Dubai no longer sees nine Indian
        // cities in its report filter.
        locations: options.locations.map((l) => l.name),
        jobLevels: options.job_levels.map((j) => j.name),
        jobRoles: of('jobRole'),
      },
      learners: learners.map((l) => ({
        id: l.id,
        name: `${l.first_name} ${l.last_name}`,
        department: l.department,
      })),
    };
  }

  /**
   * A Group report — one section per selected type.
   *
   * `full` is passed only by the export routes, and means "do not apply the
   * row cap". The screen and the file are otherwise built by the same code,
   * so a download can never disagree with what the admin just looked at.
   */
  async buildGroup(
    scope: OrgScope,
    spec: ReportSpec,
    full = false,
  ): Promise<{ window: string; range: { from: string; to: string } | null; reports: BuiltReport[] }> {
    const w = reportWindow(spec.window, undefined, spec.range);
    const before = previousReportWindow(w);
    const reports: BuiltReport[] = [];
    for (const type of spec.types) {
      const built = await this.buildOne(scope, type, w, spec.filter, spec.userId, full, spec.groupBy ?? null);
      if (!built) continue;
      if (before) {
        const then = await this.buildOne(scope, type, before, spec.filter, spec.userId, false, spec.groupBy ?? null);
        if (then) {
          built.previous = {
            range: { from: before.from, to: before.to },
            label: before.label,
            kpis: then.kpis,
            ...(then.breakdown ? { breakdown: then.breakdown.rows } : {}),
          };
        }
      }
      reports.push(built);
    }
    return { window: w.label, range: rangeOf(w), reports };
  }

  /**
   * WHO stands behind a Group report section, for small-group privacy (the
   * admin assistant, doc 06 A4): the distinct people whose activity the
   * figures are made of, not everyone who works there. A department of eight
   * with one active learner is one person's results. Same rows, same window
   * rule as `buildOne`, so it cannot disagree with the figures it guards.
   */
  async reportContributors(
    scope: OrgScope,
    type: ReportTypeKey,
    spec: Pick<ReportSpec, 'window' | 'range' | 'filter'>,
  ): Promise<{ now: ReportContributors; before: ReportContributors | null }> {
    const w = reportWindow(spec.window, undefined, spec.range);
    const prior = previousReportWindow(w);
    const unique = (rows: (Attributes & { user_id: number })[]) => [...new Map(rows.map((r) => [Number(r.user_id), r])).values()];
    if (type === 'completion') {
      const all = await this.repository.assignmentsFiltered(scope, spec.filter);
      const at = (win: ReportWindow): ReportContributors => {
        const rows = all.filter((a) => within(activityAt(a), win));
        return { people: unique(rows), scored: unique(rows.filter((a) => isComplete(a) && Number(a.best_score) > 0)) };
      };
      return { now: at(w), before: prior ? at(prior) : null };
    }
    if (type === 'assessment') {
      const all = await this.repository.attemptsFiltered(scope, spec.filter);
      const at = (win: ReportWindow): ReportContributors => {
        const people = unique(all.filter((a) => within(a.submitted_at, win)));
        return { people, scored: people };
      };
      return { now: at(w), before: prior ? at(prior) : null };
    }
    if (type === 'hours') {
      const learners = await this.repository.learnersFiltered(scope, spec.filter);
      const at = async (win: ReportWindow): Promise<ReportContributors> => {
        const minutes = await this.hours.minutesByUserInWindow(scope, win.from, win.to);
        const people = learners.filter((l) => (minutes.get(Number(l.id))?.minutes ?? 0) > 0).map((l) => ({ ...l, user_id: Number(l.id) }));
        return { people, scored: people };
      };
      return { now: await at(w), before: prior ? await at(prior) : null };
    }
    // Attendance and trainer delivery: people on a roster.
    const at = async (win: ReportWindow): Promise<ReportContributors> => {
      const people = unique(await this.repository.attendanceByLearner(scope, win, spec.filter));
      return { people, scored: people };
    };
    return { now: await at(w), before: prior ? await at(prior) : null };
  }

  /** An Individual report — one person, every course and attempt they have. */
  async buildIndividual(
    scope: OrgScope,
    userId: number,
    windowKey: string,
    range?: { from: string; to: string } | null,
  ) {
    const w = reportWindow(windowKey, undefined, range);
    const [learners, assignments, attempts, minutes, skills] = await Promise.all([
      this.repository.learnersFiltered(scope, {}, userId),
      this.repository.assignmentsFiltered(scope, {}, userId),
      this.repository.attemptsFiltered(scope, {}, userId),
      this.hours.minutesByUserInWindow(scope, w.from, w.to),
      this.competencies.listMyCompetencies(scope, userId),
    ]);
    const person = learners[0] ?? null;
    if (!person) return { window: w.label, range: rangeOf(w), person: null, report: null, skillsReport: null };

    /*
     * Their gained skills, all-time (a skill held is held whatever the window),
     * as a second table that rides along in the spreadsheet too (2026-12-01).
     */
    const skillsReport: BuiltReport = {
      key: 'individual_skills',
      title: `Skills held: ${person.first_name} ${person.last_name}`,
      kpis: [
        { label: 'Skills held', value: String(skills.length) },
        { label: 'Advanced', value: String(skills.filter((s) => s.level === 'advanced').length) },
        { label: 'Skill areas', value: String(new Set(skills.map((s) => s.domain ?? '')).size) },
      ],
      columns: ['Skill', 'Area', 'Level', 'From course', 'Earned'],
      rows: skills.map((s) => [
        s.skill,
        s.domain ?? '—',
        s.level.charAt(0).toUpperCase() + s.level.slice(1),
        s.source_course ?? '—',
        indiaDayOf(String(s.earned_at)) ?? '—',
      ]),
      totalRows: skills.length,
    };

    const inWindow = assignments.filter((a) =>
      within(activityAt(a), w),
    );
    const completed = inWindow.filter((a) => isComplete(a));
    const scored = attempts.filter((a) => within(a.submitted_at, w));
    const mins = minutes.get(userId)?.minutes ?? 0;

    const report: BuiltReport = {
      key: 'individual',
      title: `Individual report — ${person.first_name} ${person.last_name}`,
      kpis: [
        { label: 'Courses in period', value: String(inWindow.length) },
        { label: 'Completed', value: String(completed.length) },
        { label: 'Avg attempt score', value: avgLabel(scored.map((a) => Number(a.percentage))) },
        { label: 'Learning hours', value: `${round1(mins / 60)}h` },
        { label: 'Attempts', value: String(scored.length) },
      ],
      columns: ['Course', 'Progress', 'Status', 'Best score', 'Last activity'],
      rows: inWindow.map((a) => [
        a.course_name,
        `${percent(a.completed_lessons, a.total_lessons)}%`,
        statusOf(a),
        a.best_score === null ? '—' : `${Math.round(Number(a.best_score))}%`,
        indiaDayOf(activityAt(a)) ?? '—',
      ]),
      totalRows: inWindow.length,
    };

    return {
      window: w.label,
      range: rangeOf(w),
      person: {
        id: person.id,
        name: `${person.first_name} ${person.last_name}`,
        email: person.email,
        department: person.department,
        location: person.location,
        job_role: person.job_role,
        job_level: person.job_level,
      },
      report,
      skillsReport,
    };
  }

  /**
   * A Comparison — N items of one dimension, side by side on M metrics.
   *
   * 2026-12-11 (v2 brief `2026-12-11-reports-custom-period.md`):
   * - `items` names each compared item with its `members` (learners in it),
   *   so a reader can put totals per head;
   * - "Assessment results" with no attempts is `—`, not `0%`;
   * - "Certificates issued" counts issued, unrevoked certificates by issue
   *   day, not completed courses scoring 60%+ (which never counted a course
   *   without an assessment);
   * - each metric carries `previous`, the same figures for the period before.
   */
  async buildComparison(scope: OrgScope, spec: ComparisonSpec): Promise<{
    window: string;
    range: { from: string; to: string } | null;
    items: { key: string; label: string; members: number }[];
    reports: BuiltReport[];
  }> {
    const w = reportWindow(spec.window, undefined, spec.range);
    const dimension = COMPARISON_DIMENSIONS.find((d) => d.key === spec.dimension);
    if (!dimension || spec.items.length === 0) return { window: w.label, range: rangeOf(w), items: [], reports: [] };
    const before = previousReportWindow(w);

    const [assignments, attempts, learners] = await Promise.all([
      this.repository.assignmentsFiltered(scope, {}),
      this.repository.attemptsFiltered(scope, {}),
      this.repository.learnersFiltered(scope, {}),
    ]);

    /** Which learners belong to one compared item. */
    const membersOf = (item: string): Set<number> => {
      if (dimension.key === 'individual') return new Set([Number(item)]);
      const column =
        dimension.key === 'department' ? 'department'
        : dimension.key === 'location' ? 'location'
        : dimension.key === 'jobLevel' ? 'job_level'
        : 'job_role';
      return new Set(
        learners
          .filter((l) => (l as unknown as Record<string, string | null>)[column] === item)
          .map((l) => Number(l.id)),
      );
    };
    const labelOf = (item: string) => {
      if (dimension.key !== 'individual') return item;
      const l = learners.find((x) => String(x.id) === String(item));
      return l ? `${l.first_name} ${l.last_name}` : item;
    };
    const members = new Map(spec.items.map((item) => [item, membersOf(item)]));

    /** Every metric's value per item for one window; `null` where there is nothing to measure. */
    const measure = async (win: ReportWindow) => {
      const wanted = (k: string) => spec.metrics.includes(k);
      const [minutes, certs] = await Promise.all([
        wanted('hours') ? this.hours.minutesByUserInWindow(scope, win.from, win.to) : Promise.resolve(new Map<number, { minutes: number }>()),
        wanted('certificates') ? this.repository.certificatesIssued(scope, win) : Promise.resolve([] as { user_id: number }[]),
      ]);
      const out = new Map<string, Map<string, number | null>>();
      for (const metricKey of spec.metrics) {
        const values = new Map<string, number | null>();
        for (const item of spec.items) {
          const mine = members.get(item)!;
          const assigned = assignments.filter(
            (a) => mine.has(Number(a.user_id)) && within(activityAt(a), win),
          );
          let value: number | null = 0;
          if (metricKey === 'completion') {
            value = assigned.length ? Math.round((assigned.filter(isComplete).length / assigned.length) * 100) : 0;
          } else if (metricKey === 'enrolments') {
            value = assigned.length;
          } else if (metricKey === 'score') {
            const scores = attempts
              .filter((a) => mine.has(Number(a.user_id)) && within(a.submitted_at, win))
              .map((a) => Number(a.percentage));
            value = scores.length ? avg(scores) : null;
          } else if (metricKey === 'hours') {
            const total = [...mine].reduce((sum, id) => sum + (minutes.get(id)?.minutes ?? 0), 0);
            value = round1(total / 60);
          } else if (metricKey === 'certificates') {
            value = certs.filter((c) => mine.has(Number(c.user_id))).length;
          }
          values.set(item, value);
        }
        out.set(metricKey, values);
      }
      return out;
    };

    const now = await measure(w);
    const then = before ? await measure(before) : null;

    const reports: BuiltReport[] = [];
    for (const metricKey of spec.metrics) {
      const metric = COMPARISON_METRICS.find((m) => m.key === metricKey);
      if (!metric) continue;
      const show = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v}${metric.unit}`);
      const data = spec.items.map((item) => ({ label: labelOf(item), value: now.get(metricKey)!.get(item) ?? null }));
      reports.push({
        key: `cmp-${metric.key}`,
        title: `${metric.label} by ${dimension.label.toLowerCase()}`,
        kpis: data.map((d) => ({ label: d.label, value: show(d.value) })),
        columns: [dimension.label.replace(/s$/, ''), metric.label],
        rows: data.map((d) => [d.label, show(d.value)]),
        chart: {
          labels: data.map((d) => d.label),
          data: data.map((d) => d.value ?? 0),
          axisLabel: metric.label,
        },
        totalRows: data.length,
        ...(before && then
          ? {
              previous: {
                range: { from: before.from, to: before.to },
                label: before.label,
                kpis: spec.items.map((item) => ({ label: labelOf(item), value: show(then.get(metricKey)!.get(item)) })),
              },
            }
          : {}),
      });
    }
    return {
      window: w.label,
      range: rangeOf(w),
      items: spec.items.map((item) => ({ key: item, label: labelOf(item), members: members.get(item)!.size })),
      reports,
    };
  }

  // ── One group-report section ──────────────────────────────────────────

  private async buildOne(
    scope: OrgScope,
    type: ReportTypeKey,
    w: ReportWindow,
    filter: AudienceFilter,
    userId?: number,
    full = false,
    groupBy: GroupByKey | null = null,
  ): Promise<BuiltReport | null> {
    if (type === 'completion') {
      const all = await this.repository.assignmentsFiltered(scope, filter, userId);
      const inWindow = all.filter((a) => within(activityAt(a), w));
      const done = inWindow.filter(isComplete);
      const scores = done.map((a) => Number(a.best_score)).filter((n) => !Number.isNaN(n) && n > 0);
      return cap({
        key: type,
        title: 'Course completion',
        kpis: [
          { label: 'Completions', value: String(done.length) },
          { label: 'Enrolments in period', value: String(inWindow.length) },
          { label: 'Completion rate', value: `${percent(done.length, inWindow.length)}%` },
          // The best score on completed courses that have one; "—" when none do (2026-12-11).
          { label: 'Avg best score', value: avgLabel(scores) },
        ],
        columns: ['Learner', 'Department', 'Location', 'Course', 'Progress', 'Completed on', 'Score'],
        rows: inWindow
          .sort((a, b) => (b.last_completed_at ?? '').localeCompare(a.last_completed_at ?? ''))
          .map((a) => [
            `${a.first_name} ${a.last_name}`,
            a.department ?? '—',
            a.location ?? '—',
            a.course_name,
            `${percent(a.completed_lessons, a.total_lessons)}%`,
            isComplete(a) && a.completed_at ? (indiaDayOf(String(a.completed_at)) ?? '—') : '—',
            a.best_score === null ? '—' : `${Math.round(Number(a.best_score))}%`,
          ]),
        chart: {
          labels: ['Enrolments', 'Completions'],
          data: [inWindow.length, done.length],
          axisLabel: 'Courses',
        },
        totalRows: inWindow.length,
        ...(groupBy ? {
          breakdown: breakdownOf(groupBy, inWindow, ['Learners', 'Enrolments', 'Completions', 'Completion rate', 'Avg best score'], (rows) => {
            const d = rows.filter(isComplete);
            return [
              new Set(rows.map((a) => a.user_id)).size,
              rows.length,
              d.length,
              `${percent(d.length, rows.length)}%`,
              avgLabel(d.map((a) => Number(a.best_score)).filter((n) => !Number.isNaN(n) && n > 0)),
            ];
          }),
        } : {}),
      }, full);
    }

    if (type === 'hours') {
      const [learners, minutes] = await Promise.all([
        this.repository.learnersFiltered(scope, filter, userId),
        this.hours.minutesByUserInWindow(scope, w.from, w.to),
      ]);
      const rows = learners.map((l) => {
        const m = minutes.get(Number(l.id));
        return {
          job_role: l.job_role,
          job_level: l.job_level,
          attrLocation: l.location,
          attrDepartment: l.department,
          name: `${l.first_name} ${l.last_name}`,
          department: l.department ?? '—',
          location: l.location ?? '—',
          level: l.job_level ?? '—',
          windowHours: round1((m?.minutes ?? 0) / 60),
          allTimeHours: round1((m?.allTime ?? 0) / 60),
        };
      }).sort((a, b) => b.windowHours - a.windowHours);
      const total = rows.reduce((a, r) => a + r.windowHours, 0);
      return cap({
        key: type,
        title: 'Learning hours',
        kpis: [
          { label: 'Hours in period', value: `${round1(total)}h` },
          { label: 'Learners', value: String(rows.length) },
          { label: 'Avg per learner', value: `${rows.length ? round1(total / rows.length) : 0}h` },
          { label: 'All-time hours', value: `${round1(rows.reduce((a, r) => a + r.allTimeHours, 0))}h` },
        ],
        columns: ['Learner', 'Department', 'Location', 'Job level', 'Hours (period)', 'Hours (all time)'],
        rows: rows.map((r) => [r.name, r.department, r.location, r.level, `${r.windowHours}h`, `${r.allTimeHours}h`]),
        chart: {
          labels: rows.slice(0, 10).map((r) => r.name),
          data: rows.slice(0, 10).map((r) => r.windowHours),
          axisLabel: 'Hours',
        },
        totalRows: rows.length,
        ...(groupBy ? {
          breakdown: breakdownOf(
            groupBy,
            rows.map((r) => ({ ...r, department: r.attrDepartment, location: r.attrLocation })),
            ['Learners', 'Hours in period', 'Avg per learner'],
            (g) => {
              const h = g.reduce((a, r) => a + r.windowHours, 0);
              return [g.length, `${round1(h)}h`, `${g.length ? round1(h / g.length) : 0}h`];
            },
          ),
        } : {}),
      }, full);
    }

    if (type === 'assessment') {
      const all = await this.repository.attemptsFiltered(scope, filter, userId);
      const inWindow = all.filter((a) => within(a.submitted_at, w));
      const passed = inWindow.filter((a) => Number(a.is_passed) === 1);
      const bins = [0, 0, 0, 0, 0];
      for (const a of inWindow) {
        const p = Number(a.percentage);
        bins[p < 60 ? 0 : p < 70 ? 1 : p < 80 ? 2 : p < 90 ? 3 : 4]++;
      }
      return cap({
        key: type,
        title: 'Assessment results',
        kpis: [
          { label: 'Attempts', value: String(inWindow.length) },
          { label: 'Passed', value: String(passed.length) },
          { label: 'Pass rate', value: `${percent(passed.length, inWindow.length)}%` },
          { label: 'Avg attempt score', value: avgLabel(inWindow.map((a) => Number(a.percentage))) },
        ],
        columns: ['Learner', 'Department', 'Course', 'Assessment', 'Score', 'Result', 'Submitted'],
        rows: inWindow
          .sort((a, b) => Number(b.percentage) - Number(a.percentage))
          .map((a) => [
            `${a.first_name} ${a.last_name}`,
            a.department ?? '—',
            a.course_name,
            a.assessment_title,
            `${Math.round(Number(a.percentage))}%`,
            Number(a.is_passed) === 1 ? 'Pass' : 'Fail',
            indiaDayOf(a.submitted_at) ?? '—',
          ]),
        chart: {
          labels: ['Below 60', '60–69', '70–79', '80–89', '90–100'],
          data: bins,
          axisLabel: 'Attempts',
        },
        totalRows: inWindow.length,
        ...(groupBy ? {
          breakdown: breakdownOf(groupBy, inWindow, ['Attempts', 'Passed', 'Pass rate', 'Avg attempt score'], (g) => {
            const p = g.filter((a) => Number(a.is_passed) === 1).length;
            return [g.length, p, `${percent(p, g.length)}%`, avgLabel(g.map((a) => Number(a.percentage)))];
          }),
        } : {}),
      }, full);
    }

    if (type === 'attendance') {
      const [rows, seats] = await Promise.all([
        this.repository.attendanceBySession(scope, w, filter),
        groupBy ? this.repository.attendanceByLearner(scope, w, filter) : Promise.resolve([]),
      ]);
      // A register nobody took is not 0% attendance (2026-12-11): it is left
      // out of the rate and named, "Upcoming" before the day, "Not marked" after.
      const today = localDay();
      const marked = rows.filter(isMarked);
      const enrolled = marked.reduce((a, r) => a + Number(r.enrolled), 0);
      const present = marked.reduce((a, r) => a + Number(r.present), 0);
      const unmarkedPast = rows.filter((r) => !isMarked(r) && r.date.slice(0, 10) <= today).length;
      return cap({
        key: type,
        title: 'Session attendance',
        kpis: [
          { label: 'Sessions', value: String(rows.length) },
          { label: 'Total enrolled', value: String(enrolled) },
          { label: 'Total present', value: String(present) },
          { label: 'Attendance rate', value: marked.length ? `${percent(present, enrolled)}%` : '—' },
          ...(unmarkedPast ? [{ label: 'Registers not taken', value: String(unmarkedPast) }] : []),
        ],
        columns: ['Session', 'Trainer', 'Date', 'Enrolled', 'Present', 'Attendance'],
        rows: rows.map((r) => {
          const state = isMarked(r) ? null : r.date.slice(0, 10) > today ? 'Upcoming' : 'Not marked';
          return [
            r.title,
            r.trainer ?? '—',
            r.date.slice(0, 10),
            Number(r.enrolled),
            state ?? Number(r.present),
            state ?? `${percent(Number(r.present), Number(r.enrolled))}%`,
          ];
        }),
        chart: {
          labels: marked.map((r) => r.title),
          data: marked.map((r) => percent(Number(r.present), Number(r.enrolled))),
          axisLabel: 'Attendance %',
        },
        totalRows: rows.length,
        ...(groupBy ? {
          // Per learner seat: a seat in a session whose register was taken counts towards the rate.
          breakdown: breakdownOf(groupBy, seats, ['Enrolled', 'Present', 'Attendance rate'], (g) => {
            const m = g.filter((s) => Number(s.session_marked) === 1);
            const p = m.filter((s) => Number(s.present) === 1).length;
            return [g.length, p, m.length ? `${percent(p, m.length)}%` : '—'];
          }),
        } : {}),
      }, full);
    }

    if (type === 'trainer') {
      const sessions = await this.repository.attendanceBySession(scope, w, filter);
      // `markedEnrolled` counts only sessions whose register was taken, so the
      // attendance rate is not pulled down by registers nobody took.
      const by = new Map<string, { sessions: number; enrolled: number; present: number; markedEnrolled: number }>();
      for (const s of sessions) {
        const key = s.trainer ?? 'Unassigned';
        const g = by.get(key) ?? { sessions: 0, enrolled: 0, present: 0, markedEnrolled: 0 };
        g.sessions++;
        g.enrolled += Number(s.enrolled);
        if (isMarked(s)) {
          g.present += Number(s.present);
          g.markedEnrolled += Number(s.enrolled);
        }
        by.set(key, g);
      }
      const rows = [...by.entries()].sort((a, b) => b[1].sessions - a[1].sessions);
      return cap({
        key: type,
        title: 'Trainer delivery',
        kpis: [
          { label: 'Trainers', value: String(rows.length) },
          { label: 'Sessions delivered', value: String(rows.reduce((a, [, g]) => a + g.sessions, 0)) },
          { label: 'Learners reached', value: String(rows.reduce((a, [, g]) => a + g.enrolled, 0)) },
          {
            label: 'Attendance rate',
            value: rows.some(([, g]) => g.markedEnrolled > 0)
              ? `${percent(
                rows.reduce((a, [, g]) => a + g.present, 0),
                rows.reduce((a, [, g]) => a + g.markedEnrolled, 0),
              )}%`
              : '—',
          },
        ],
        columns: ['Trainer', 'Sessions', 'Learners', 'Present', 'Attendance'],
        rows: rows.map(([t, g]) => [t, g.sessions, g.enrolled, g.present, g.markedEnrolled ? `${percent(g.present, g.markedEnrolled)}%` : 'Not marked']),
        chart: {
          labels: rows.map(([t]) => t),
          data: rows.map(([, g]) => g.sessions),
          axisLabel: 'Sessions',
        },
        totalRows: rows.length,
      }, full);
    }

    return null;
  }

  // ═══════════════════════════ DASHBOARD ═══════════════════════════════

  /** Learners who need chasing, shaped for the dashboard panel. */
  async actionRequired(scope: OrgScope) {
    const rows = await this.repository.actionRequired(scope, STALE_DAYS);
    return rows.map((r) => {
      const failed =
        r.best_score !== null && Number(r.best_score) < Number(r.passing_score ?? 60);
      const notStarted = Number(r.completed_lessons) === 0;
      return {
        user_id: r.user_id,
        name: `${r.first_name} ${r.last_name}`,
        department: r.department,
        course_id: r.course_id,
        course_name: r.course_name,
        progress: percent(r.completed_lessons, r.total_lessons),
        kind: failed ? 'failed' : notStarted ? 'not-started' : 'stalled',
        reason: failed
          ? `Failed the assessment · ${Math.round(Number(r.best_score))}%`
          : notStarted
            ? 'Has not started their course'
            : `No activity for ${STALE_DAYS}+ days · ${percent(r.completed_lessons, r.total_lessons)}% complete`,
        action: failed ? 'Reassign' : notStarted ? 'Send nudge' : 'Remind',
      };
    });
  }

  /**
   * The Action Required panel's Nudge button: remind ONE learner to finish ONE
   * course, by notification and email (`course_nudge`, transactional — §10.30).
   *
   * The (learner, course) is verified to be a real assignment in the admin's
   * own org first, so the body ids cannot reach another tenant's people. The
   * notify is best-effort by contract, but a 404 for a bad target IS surfaced,
   * because the button needs to tell the admin whether it landed.
   */
  async nudge(
    scope: OrgScope,
    userId: number,
    courseId: number,
  ): Promise<{ ok: true }> {
    const target = await this.repository.findNudgeTarget(scope, userId, courseId);
    if (!target) {
      throw new NotFoundException('No such course assignment for this learner');
    }
    void this.notifications.notify({
      organizationId: scope.organizationId,
      userIds: [userId],
      type: 'course_nudge',
      title: `A reminder to finish "${target.course_name}"`,
      body:
        `Your admin is checking in on "${target.course_name}". `
        + 'When you have a moment, open it and pick up where you left off: '
        + 'finishing it adds to your learning hours and your record.',
      link: `/my-courses/${courseId}`,
      subjectType: 'course',
      subjectId: courseId,
    });
    return { ok: true };
  }
}

// ── small helpers, deliberately not methods: no state, no scope ──────────

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function percent(part: number, whole: number): number {
  const p = Number(part);
  const w = Number(whole);
  return w > 0 ? Math.round((p / w) * 100) : 0;
}

function avg(values: number[]): number {
  const clean = values.filter((v) => Number.isFinite(v));
  return clean.length ? Math.round(clean.reduce((a, v) => a + v, 0) / clean.length) : 0;
}

/** An average as a report value: `"72%"`, or `"—"` when there is nothing to average (never a misleading 0%). */
function avgLabel(values: number[]): string {
  return values.some((v) => Number.isFinite(v)) ? `${avg(values)}%` : '—';
}

/** Whether a session's register was taken: anyone on its roster has a mark. */
function isMarked(r: { marked?: number | string | null }): boolean {
  return Number(r.marked ?? 0) > 0;
}

/**
 * Completed by the ONE definition (course-complete.sql.ts): a recorded
 * completion — with or without a certificate, under any completion rule — or
 * the default rule met. Never a lesson percentage of its own.
 */
function isComplete(a: CompletionFilterRow): boolean {
  return a.is_complete === true;
}

/** An assignment's latest activity: its completion or last lesson, else when assigned. */
function activityAt(a: CompletionFilterRow): string {
  const stamps = [a.completed_at, a.last_completed_at].filter((d): d is string => !!d).map(String);
  if (stamps.length === 0) return String(a.assigned_at);
  return stamps.reduce((x, y) => (new Date(x) >= new Date(y) ? x : y));
}

function statusOf(a: CompletionFilterRow): string {
  if (isComplete(a)) return 'Completed';
  return Number(a.completed_lessons) > 0 ? 'In progress' : 'Not started';
}

function within(date: string | null, w: { from: string; to: string }): boolean {
  const d = indiaDayOf(date);
  return d !== null && d >= w.from && d <= w.to;
}

/**
 * Applies the row cap AFTER the KPIs, so the summary still describes it all.
 *
 * `full` skips it entirely, and only the .xlsx export passes it. The cap
 * exists so a browser is not asked to lay out 20,000 table rows; a spreadsheet
 * has no such problem, and a download that silently stopped at row 500 while
 * its own KPI block described the whole population would be the worst version
 * of this — wrong, and wrong in a file that leaves the building.
 */
function cap(report: BuiltReport, full = false): BuiltReport {
  if (full || report.rows.length <= ROW_CAP) return report;
  return { ...report, rows: report.rows.slice(0, ROW_CAP), truncated: true };
}
