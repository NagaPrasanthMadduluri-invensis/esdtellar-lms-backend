import { Injectable, Logger } from '@nestjs/common';

import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { ActivityService } from '@/modules/activity/activity.service';
import { TutorReadinessService } from '@/modules/ai-tutor/readiness/tutor-readiness.service';
import { AssessmentsService } from '@/modules/assessments/assessments.service';
import { EngagementService } from '@/modules/engagement/engagement.service';
import { AdminInsightsService } from '@/modules/ai-insights/admin-insights.service';
import { AdminIntelligenceRepository } from '@/modules/ai-insights/admin-intelligence.repository';
import { AnalyticsService } from '@/modules/reports/analytics.service';
import { InsightsRepository, type AudienceFilter, type CompletionFilterRow } from '@/modules/reports/insights.repository';
import { COMPARISON_METRICS, InsightsService, REPORT_TYPES, type BuiltReport } from '@/modules/reports/insights.service';
import { reportWindow } from '@/modules/reports/periods.util';
import { indiaDayOf } from '@/tz';

import { numeric, type Block, type DraftBlock, type ExportSpec, type KpiItem } from './assistant-blocks';
import { K_ANONYMITY, Pseudonyms, smallGroupNote, splitSmallGroups } from './assistant-guards';
import { PLAYBOOK_NEVER, playbookFor } from './assistant-playbook';
import type { ToolName, ValidCall } from './assistant-tools';
import {
  STATUS_LABEL,
  areaResult,
  contentFindings,
  isCovered,
  keyTerms,
  outcomeFindings,
  questionFindings,
  topFixes,
  type ContentLessonInput,
  type QuestionInput,
} from './assistant-quality';
import { AssistantRepository, type CatalogueCourse } from './assistant.repository';

/** Course references the model may use (`C1`…), issued by the server for this request only. */
export class CourseRefs {
  private readonly byRef = new Map<string, CatalogueCourse>();
  private readonly refById = new Map<number, string>();

  add(course: CatalogueCourse): string {
    const known = this.refById.get(course.id);
    if (known) return known;
    const ref = `C${this.byRef.size + 1}`;
    this.byRef.set(ref, course);
    this.refById.set(course.id, ref);
    return ref;
  }

  refOf(id: number): string | null {
    return this.refById.get(id) ?? null;
  }

  byRefMap(): Map<string, number> {
    return new Map([...this.byRef.entries()].map(([ref, c]) => [ref, c.id]));
  }

  course(id: number): CatalogueCourse | null {
    const ref = this.refById.get(id);
    return ref ? (this.byRef.get(ref) ?? null) : null;
  }

  courseByRef(ref: string): CatalogueCourse | null {
    return this.byRef.get(ref.trim().toUpperCase()) ?? null;
  }

  list(): Array<{ ref: string; course: CatalogueCourse }> {
    return [...this.byRef.entries()].map(([ref, course]) => ({ ref, course }));
  }
}

export interface RunContext {
  scope: OrgScope;
  user: AuthenticatedUser;
  permissions: ReadonlySet<string>;
  pseudonyms: Pseudonyms;
  courses: CourseRefs;
  /** Every course the org can read (to resolve ids the reports mention). */
  catalogue: CatalogueCourse[];
  lists: { departments: string[]; locations: string[]; levels: string[] };
  features: { community: boolean; leaderboard: boolean };
}

/** What one tool hands the engine. `data` goes to the model; `blocks` to the browser. */
export interface ToolRun {
  tool: ToolName;
  /** Period label for sources, null for a current snapshot. */
  period: string | null;
  /** The org the data was read for, checked with assertSameTenant (A1). */
  organizationId: number;
  /** Pseudonymous, small groups removed. Never a name, email or id of a person. */
  data: unknown;
  blocks: DraftBlock[];
  notes: string[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const median = (values: number[]) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : round1((s[mid - 1] + s[mid]) / 2);
};

/** An assignment's latest activity (as the Reports page counts "in period"). */
function activityAt(a: CompletionFilterRow): string {
  const stamps = [a.completed_at, a.last_completed_at].filter((d): d is string => !!d).map(String);
  if (!stamps.length) return String(a.assigned_at);
  return stamps.reduce((x, y) => (new Date(x) >= new Date(y) ? x : y));
}

function within(date: string | null, w: { from: string; to: string }): boolean {
  const d = indiaDayOf(date);
  return d !== null && d >= w.from && d <= w.to;
}

/** Report bodies for the export routes (the Reports page DTOs). */
function periodBody(call: ValidCall): Record<string, unknown> {
  return call.period.range
    ? { window: 'custom', from: call.period.range.from, to: call.period.range.to }
    : { window: call.period.window };
}

/**
 * Runs one validated tool call by calling the EXISTING services (reports,
 * dashboard, admin intelligence, hours, engagement, readiness, assessments).
 * Every service here is tenant-scoped by `OrgScope`; the scope comes from the
 * JWT only. Results come back twice: pseudonymous and k-anonymous `data` for
 * the model, and blocks for the admin's browser.
 */
@Injectable()
export class AssistantRunnerService {
  private readonly logger = new Logger('AssistantRunner');

  constructor(
    private readonly analytics: AnalyticsService,
    private readonly insights: InsightsService,
    private readonly insightsRepo: InsightsRepository,
    private readonly adminInsights: AdminInsightsService,
    private readonly intel: AdminIntelligenceRepository,
    private readonly repository: AssistantRepository,
    private readonly activity: ActivityService,
    private readonly readiness: TutorReadinessService,
    private readonly assessments: AssessmentsService,
    private readonly engagement: EngagementService,
  ) {}

  async run(call: ValidCall, ctx: RunContext): Promise<ToolRun> {
    switch (call.name) {
      case 'org_overview':
        return this.orgOverview(call, ctx);
      case 'group_report':
        return this.groupReport(call, ctx);
      case 'comparison_report':
        return call.by === 'course' ? this.courseMetrics(call, ctx, 'comparison_report') : this.comparisonReport(call, ctx);
      case 'course_metrics':
        return this.courseMetrics(call, ctx, 'course_metrics');
      case 'individual_report':
        return this.individualReport(call, ctx);
      case 'course_content_check':
        return this.courseContentCheck(call, ctx);
      case 'engagement_patterns':
        return this.engagementPatterns(call, ctx);
      case 'motivation_playbook':
        return this.motivationPlaybook(call, ctx);
      default:
        return {
          tool: call.name, period: null, organizationId: ctx.scope.organizationId,
          data: { available: false }, blocks: [], notes: [`${call.name} is not available yet.`],
        };
    }
  }

  private label(call: ValidCall): string {
    return reportWindow(call.period.window, undefined, call.period.range).label;
  }

  /* ───────────────────────────── org_overview ───────────────────────────── */

  private async orgOverview(call: ValidCall, ctx: RunContext): Promise<ToolRun> {
    const { scope } = ctx;
    const dash = await this.analytics.dashboard(scope);
    const notes = ['These are current figures (the dashboard), not a figure for a period.'];
    type Dept = { dept: string; total: number; pct: number; hours_learning: number };
    const depts = (dash.deptCompletion as Dept[]).map((d) => ({
      dept: String(d.dept ?? 'Not set'), total: Number(d.total), pct: Number(d.pct), hours: Number(d.hours_learning),
    }));
    const { kept, hidden } = splitSmallGroups(depts, (d) => d.total);
    const deptRows = kept.map((d) => ({ department: d.dept, learners: d.total, completion_pct: d.pct, hours: round1(d.hours) }));
    if (hidden.length) {
      const learners = hidden.reduce((a, d) => a + d.total, 0);
      // Merged into "Other" only when the merged group is itself big enough (A4).
      if (learners >= K_ANONYMITY) {
        deptRows.push({
          department: 'Other (smaller departments)',
          learners,
          completion_pct: Math.round(hidden.reduce((a, d) => a + d.pct * d.total, 0) / learners),
          hours: round1(hidden.reduce((a, d) => a + d.hours, 0)),
        });
        notes.push(`${hidden.length} department${hidden.length === 1 ? '' : 's'} with fewer than ${K_ANONYMITY} people ${hidden.length === 1 ? 'is' : 'are'} combined into "Other".`);
      } else {
        notes.push(smallGroupNote(hidden.length, 'department'));
      }
    }
    const hiddenNames = hidden.map((d) => d.dept).filter(Boolean);
    const signals = (dash.insights as { text: string }[])
      .map((i) => i.text)
      .filter((t) => !hiddenNames.some((n) => t.includes(n)));

    const data: Record<string, unknown> = {
      snapshot: 'current',
      headline: dash.headline,
      engagement: {
        avg_score: dash.engagement.avgScore,
        pass_rate: dash.engagement.passRate,
        total_hours: dash.engagement.totalHours,
        hours_this_month: dash.engagement.hoursThisMonth,
        avg_hours_per_learner: dash.engagement.avgHoursPerLearner,
        certificates_issued: dash.engagement.certificatesIssued,
        active_courses: dash.engagement.activeCourses,
      },
      status_split: dash.statusBreakdown,
      departments: deptRows,
      signals,
    };

    // The intelligence half needs the Reports permission (its own page does).
    let attention: { name: string; flags: string[] }[] = [];
    if (ctx.permissions.has('view_reports')) {
      const [inactivity, courseRows] = await Promise.all([
        this.intel.inactivity(scope, 30),
        this.intel.courseEffectiveness(scope),
      ]);
      attention = courseRows
        .map((c) => {
          const denom = Number(c.enrolled) * Number(c.lessons);
          const done = denom > 0 ? Math.round((Number(c.lesson_completions) / denom) * 100) : 0;
          const flags: string[] = [];
          if (Number(c.assessments) === 0) flags.push('no assessment');
          if (Number(c.lessons) > 0 && done < 40) flags.push('low completion');
          if (c.avg_score !== null && Number(c.avg_score) < 60) flags.push('low scores');
          return { id: Number(c.course_id), name: c.name, flags };
        })
        .filter((c) => c.flags.length)
        .slice(0, 8)
        .map((c) => ({ ...c, ref: ctx.courses.add(this.catalogueCourse(ctx, c.id, c.name)) }))
        .map(({ ref, name, flags }) => ({ ref, name, flags }));
      data.inactive_30_days = { inactive: inactivity.inactive, of_learners: inactivity.total };
      data.courses_needing_attention = attention;
    } else {
      notes.push("Course effectiveness and inactivity need the Reports permission, which your role doesn't have.");
    }

    const h = dash.headline;
    const e = dash.engagement;
    const blocks: DraftBlock[] = [
      {
        type: 'kpi',
        title: 'Organisation at a glance',
        source: { tool: 'org_overview', period: null },
        items: [
          { label: 'Learners', value: h.totalLearners },
          { label: 'Active learners', value: h.activeLearners },
          { label: 'Completion rate', value: `${h.completionRate}%` },
          { label: 'In progress', value: h.inProgress },
          { label: 'Overdue', value: h.overdue },
          { label: 'Pass rate', value: `${e.passRate}%` },
          { label: 'Hours this month', value: `${e.hoursThisMonth}h` },
          { label: 'Certificates issued', value: e.certificatesIssued },
        ],
      },
      {
        type: 'table',
        title: 'Completion by department',
        source: { tool: 'org_overview', period: null },
        columns: ['Department', 'Learners', 'Completion', 'Hours'],
        rows: deptRows.map((d) => [d.department, d.learners, `${d.completion_pct}%`, `${d.hours}h`]),
        note: hidden.length ? notes[notes.length - 1] : null,
        export: ctx.permissions.has('view_reports') ? { method: 'GET', path: '/api/admin/export' } : null,
      },
      {
        type: 'chart',
        chart: 'bar',
        title: 'Completion rate by department',
        source: { tool: 'org_overview', period: null },
        labels: deptRows.map((d) => d.department),
        series: [{ name: 'Completion rate', data: deptRows.map((d) => d.completion_pct) }],
        unit: '%',
      },
    ];
    if (attention.length) {
      blocks.push({
        type: 'table',
        title: 'Courses that may need attention',
        source: { tool: 'org_overview', period: null },
        columns: ['Course', 'Why'],
        rows: attention.map((c) => [c.name, c.flags.join(', ')]),
      });
    }
    return { tool: 'org_overview', period: null, organizationId: scope.organizationId, data, blocks, notes };
  }

  private catalogueCourse(ctx: RunContext, id: number, name: string): CatalogueCourse {
    return ctx.catalogue.find((c) => c.id === id) ?? { id, public_id: String(id), name, enrolled: 0 };
  }

  /* ───────────────────────────── group_report ───────────────────────────── */

  private async groupReport(call: ValidCall, ctx: RunContext): Promise<ToolRun> {
    const { scope } = ctx;
    const label = this.label(call);
    const notes: string[] = [];

    // Audiences: one filter, or one per value when the admin named several of one kind.
    type Audience = { label: string; filter: AudienceFilter; body: Record<string, unknown> };
    const dims: Array<{ key: 'department' | 'location' | 'jobLevel'; body: string; values: string[] }> = [
      { key: 'department', body: 'department', values: call.departments },
      { key: 'location', body: 'location', values: call.locations },
      { key: 'jobLevel', body: 'job_level', values: call.levels },
    ];
    const multi = dims.find((d) => d.values.length > 1) ?? null;
    const base: AudienceFilter = {};
    const baseBody: Record<string, unknown> = {};
    for (const d of dims) {
      if (d === multi || !d.values.length) continue;
      if (multi && d.values.length > 1) notes.push(`Only one list of groups can be split at a time; ${d.body.replace('_', ' ')} used "${d.values[0]}".`);
      (base as Record<string, string>)[d.key] = d.values[0];
      baseBody[d.body] = d.values[0];
    }
    const audiences: Audience[] = multi
      ? multi.values.slice(0, 6).map((v) => ({
          label: v,
          filter: { ...base, [multi.key]: v },
          body: { ...baseBody, [multi.body]: v },
        }))
      : [{
          label: Object.values(baseBody).length ? Object.values(baseBody).join(' · ') : 'Everyone',
          filter: base,
          body: baseBody,
        }];

    const results: Array<{ audience: Audience; people: number; reports: BuiltReport[]; learners: Awaited<ReturnType<InsightsRepository['learnersFiltered']>> }> = [];
    let hiddenAudiences = 0;
    for (const audience of audiences) {
      const learners = await this.insightsRepo.learnersFiltered(scope, audience.filter);
      const filtered = audience.label !== 'Everyone';
      if (filtered && learners.length < K_ANONYMITY) {
        hiddenAudiences++;
        continue;
      }
      const built = await this.insights.buildGroup(scope, {
        types: call.metrics as never,
        window: call.period.window,
        range: call.period.range,
        filter: audience.filter,
        groupBy: (call.groupBy ?? null) as never,
      });
      results.push({ audience, people: learners.length, reports: built.reports, learners });
    }
    if (hiddenAudiences) notes.push(smallGroupNote(hiddenAudiences));

    const data = {
      period: label,
      audiences: results.map((r) => ({
        group: r.audience.label,
        people: r.people,
        reports: r.reports.map((rep) => this.reportForModel(rep, call, r.learners, ctx, notes)),
      })),
    };

    const blocks: DraftBlock[] = [];
    const exportFor = (body: Record<string, unknown>): ExportSpec => ({
      method: 'POST',
      path: '/api/admin/reports/group/export',
      body: { types: call.metrics, ...periodBody(call), ...body, ...(call.groupBy ? { group_by: call.groupBy } : {}) },
    });
    if (results.length === 1) {
      const r = results[0];
      for (const rep of r.reports) {
        blocks.push({
          type: 'kpi',
          title: `${rep.title}: ${r.audience.label}`,
          source: { tool: 'group_report', period: label },
          items: rep.kpis.map((k, i) => ({
            label: k.label,
            value: k.value,
            ...(call.comparePrevious && rep.previous ? { previous: rep.previous.kpis[i]?.value ?? null } : {}),
          })),
          note: call.comparePrevious && rep.previous ? `Previous: ${rep.previous.label}` : null,
          export: exportFor(r.audience.body),
        });
        if (rep.breakdown) {
          const b = this.breakdownKept(rep, r.learners, call, notes);
          blocks.push({
            type: 'table',
            title: `${rep.title} by ${b.label.toLowerCase()}`,
            source: { tool: 'group_report', period: label },
            columns: b.columns,
            rows: b.rows,
            note: b.hidden ? smallGroupNote(b.hidden) : null,
            export: exportFor(r.audience.body),
          });
        }
        if (rep.chart && (rep.key === 'completion' || rep.key === 'assessment')) {
          blocks.push({
            type: 'chart', chart: 'bar', title: rep.title, source: { tool: 'group_report', period: label },
            labels: rep.chart.labels, series: [{ name: rep.chart.axisLabel, data: rep.chart.data }], unit: '',
          });
        }
      }
    } else if (results.length > 1) {
      for (const type of call.metrics) {
        const first = results.find((r) => r.reports.some((x) => x.key === type))?.reports.find((x) => x.key === type);
        if (!first) continue;
        blocks.push({
          type: 'table',
          title: `${first.title} by group`,
          source: { tool: 'group_report', period: label },
          columns: ['Group', 'People', ...first.kpis.map((k) => k.label)],
          rows: results.map((r) => {
            const rep = r.reports.find((x) => x.key === type);
            return [r.audience.label, r.people, ...first.kpis.map((_, i) => rep?.kpis[i]?.value ?? '—')];
          }),
          note: hiddenAudiences ? smallGroupNote(hiddenAudiences) : null,
          export: exportFor(results[0].audience.body),
        });
      }
    }
    return { tool: 'group_report', period: label, organizationId: scope.organizationId, data, blocks, notes: [...new Set(notes)] };
  }

  /** The people count per breakdown value, from the audience's learners (A4). */
  private breakdownKept(
    rep: BuiltReport,
    learners: Array<{ department: string | null; location: string | null; job_level: string | null; job_role: string | null }>,
    call: ValidCall,
    notes: string[],
  ) {
    const b = rep.breakdown!;
    const by = b.by as 'department' | 'location' | 'job_level' | 'job_role';
    const size = new Map<string, number>();
    for (const l of learners) {
      const key = (l[by] ?? '').trim() || 'Not set';
      size.set(key, (size.get(key) ?? 0) + 1);
    }
    const { kept, hidden } = splitSmallGroups(b.rows, (row) => size.get(String(row[0])) ?? 0);
    if (hidden.length) notes.push(smallGroupNote(hidden.length, b.label.toLowerCase()));
    void call;
    return { label: b.label, columns: b.columns, rows: kept, hidden: hidden.length };
  }

  /** One report section as the model sees it: KPIs, previous KPIs, k-anonymous breakdown, pseudonymous trainer rows. */
  private reportForModel(
    rep: BuiltReport,
    call: ValidCall,
    learners: Array<{ department: string | null; location: string | null; job_level: string | null; job_role: string | null }>,
    ctx: RunContext,
    notes: string[],
  ) {
    const out: Record<string, unknown> = {
      report: rep.key,
      title: rep.title,
      kpis: Object.fromEntries(rep.kpis.map((k) => [k.label, k.value])),
    };
    if (call.comparePrevious && rep.previous) {
      out.previous = { period: rep.previous.label, kpis: Object.fromEntries(rep.previous.kpis.map((k) => [k.label, k.value])) };
    }
    if (rep.breakdown) {
      const b = this.breakdownKept(rep, learners, call, notes);
      out.breakdown = { by: b.label, columns: b.columns, rows: b.rows };
    }
    if (rep.key === 'trainer') {
      // Trainers are people: pseudonyms only (A3).
      out.trainers = rep.rows.slice(0, 10).map((r) => [ctx.pseudonyms.tagForName(String(r[0])), ...r.slice(1)]);
    }
    if (rep.key === 'assessment' && rep.chart) {
      out.score_bands = Object.fromEntries(rep.chart.labels.map((l, i) => [l, rep.chart!.data[i]]));
    }
    return out;
  }

  /* ─────────────────────────── comparison_report ────────────────────────── */

  private async comparisonReport(call: ValidCall, ctx: RunContext): Promise<ToolRun> {
    const { scope } = ctx;
    const label = this.label(call);
    const notes: string[] = [];
    const dimension = call.by === 'level' ? 'jobLevel' : call.by!;
    const list = call.by === 'department' ? ctx.lists.departments : call.by === 'location' ? ctx.lists.locations : ctx.lists.levels;
    const items = (call.members.length ? call.members : list).slice(0, 12);
    if (!call.members.length && list.length > 12) notes.push(`Only the first 12 ${call.by}s are compared; name the ones you want to see others.`);
    if (!items.length) {
      return { tool: 'comparison_report', period: label, organizationId: scope.organizationId, data: { items: [] }, blocks: [], notes: [`There are no ${call.by}s to compare.`] };
    }
    const built = await this.insights.buildComparison(scope, {
      dimension, items, metrics: call.metrics, window: call.period.window, range: call.period.range,
    });
    const { kept, hidden } = splitSmallGroups(built.items, (i) => i.members);
    if (hidden.length) notes.push(smallGroupNote(hidden.length, call.by === 'level' ? 'job level' : call.by!));
    const keptLabels = new Set(kept.map((i) => i.label));
    const metricLabel = (key: string) => COMPARISON_METRICS.find((m) => m.key === key)?.label ?? key;

    const perMetric = built.reports.map((rep, idx) => {
      const key = call.metrics[idx];
      const values = rep.kpis.filter((k) => keptLabels.has(k.label));
      const previous = rep.previous?.kpis.filter((k) => keptLabels.has(k.label)) ?? null;
      return { key, label: metricLabel(key), values, previous, previousLabel: rep.previous?.label ?? null };
    });

    const data = {
      period: label,
      compared_by: call.by,
      items: kept.map((i) => ({ name: i.label, people: i.members })),
      metrics: perMetric.map((m) => ({
        metric: m.label,
        values: Object.fromEntries(m.values.map((v) => [v.label, v.value])),
        ...(call.comparePrevious && m.previous ? { previous: { period: m.previousLabel, values: Object.fromEntries(m.previous.map((v) => [v.label, v.value])) } } : {}),
      })),
    };

    const exportSpec: ExportSpec = {
      method: 'POST',
      path: '/api/admin/reports/comparison/export',
      body: { dimension, items: kept.map((i) => i.key), metrics: call.metrics, ...periodBody(call) },
    };
    const dimLabel = call.by === 'level' ? 'Job level' : call.by === 'department' ? 'Department' : 'Location';
    const blocks: DraftBlock[] = kept.length
      ? [
          {
            type: 'table',
            title: `Comparison by ${dimLabel.toLowerCase()}`,
            source: { tool: 'comparison_report', period: label },
            columns: [dimLabel, 'People', ...perMetric.map((m) => m.label)],
            rows: kept.map((i) => [i.label, i.members, ...perMetric.map((m) => m.values.find((v) => v.label === i.label)?.value ?? '—')]),
            note: hidden.length ? smallGroupNote(hidden.length, dimLabel.toLowerCase()) : null,
            export: exportSpec,
          },
          ...perMetric.map((m): DraftBlock => ({
            type: 'chart',
            chart: 'bar',
            title: `${m.label} by ${dimLabel.toLowerCase()}`,
            source: { tool: 'comparison_report', period: label },
            labels: m.values.map((v) => v.label),
            series: [{ name: m.label, data: m.values.map((v) => numeric(v.value) ?? 0) }],
            unit: COMPARISON_METRICS.find((x) => x.key === m.key)?.unit ?? '',
          })),
        ]
      : [];
    return { tool: 'comparison_report', period: label, organizationId: scope.organizationId, data, blocks, notes };
  }

  /* ─────────────────────────── individual_report ────────────────────────── */

  /**
   * One person's learning (A1, A3): the model sees a pseudonym and course
   * figures only; the person's name appears in the blocks for the admin.
   * Every view is written to the Activity Log as `ai_assistant.person_viewed`.
   */
  private async individualReport(call: ValidCall, ctx: RunContext): Promise<ToolRun> {
    const { scope, user } = ctx;
    const label = this.label(call);
    const built = await this.insights.buildIndividual(scope, call.personId!, call.period.window, call.period.range);
    if (!built.person || !built.report) {
      return {
        tool: 'individual_report', period: label, organizationId: scope.organizationId,
        data: { found: false }, blocks: [], notes: ["That person isn't an active learner in your organisation."],
      };
    }
    const person = built.person;
    const name = String(person.name ?? '').trim();
    const tag = ctx.pseudonyms.tagFor(Number(person.id), name);
    await this.activity.record(scope, {
      type: 'ai_assistant.person_viewed',
      detail: `Individual report (${label}) opened in the AI assistant`,
      actor: { userId: user.userId, firstName: user.firstName, lastName: user.lastName },
      subjectType: 'user',
      subjectId: Number(person.id),
    });

    const rep = built.report;
    const skills = built.skillsReport;
    const data = {
      person: tag,
      period: label,
      kpis: Object.fromEntries(rep.kpis.map((k) => [k.label, k.value])),
      courses: rep.rows.slice(0, 25).map((r) => ({ course: r[0], progress: r[1], status: r[2], best_score: r[3], last_activity: r[4] })),
      ...(rep.rows.length > 25 ? { more_courses: rep.rows.length - 25 } : {}),
      skills: skills ? Object.fromEntries(skills.kpis.map((k) => [k.label, k.value])) : null,
    };
    const exportSpec: ExportSpec = {
      method: 'POST',
      path: '/api/admin/reports/individual/export',
      body: { user_id: Number(person.id), ...periodBody(call) },
    };
    const blocks: DraftBlock[] = [
      {
        type: 'kpi',
        title: `Learning report: ${name}`,
        source: { tool: 'individual_report', period: label },
        items: rep.kpis.map((k) => ({ label: k.label, value: k.value })),
        export: exportSpec,
      },
    ];
    if (rep.rows.length) {
      blocks.push({
        type: 'table',
        title: `Courses: ${name}`,
        source: { tool: 'individual_report', period: label },
        columns: rep.columns,
        rows: rep.rows.slice(0, 50),
        note: rep.rows.length > 50 ? `Showing 50 of ${rep.rows.length} courses; the export has them all.` : null,
        export: exportSpec,
      });
    }
    return {
      tool: 'individual_report', period: label, organizationId: scope.organizationId, data, blocks,
      notes: ['This report is about one person: it was recorded in the Activity Log.'],
    };
  }

  /* ────────────────────────── course_content_check ──────────────────────── */

  /**
   * The §4 rubric for one course: outcomes (existing report figures plus the
   * course aggregates), assessment health (per-question counts, coverage
   * against the tutor index) and content (tutor readiness). The server
   * scores; the model only explains and prioritises.
   */
  private async courseContentCheck(call: ValidCall, ctx: RunContext): Promise<ToolRun> {
    const { scope } = ctx;
    const courseId = call.courseIds[0];
    const course = ctx.courses.course(courseId) ?? (await this.repository.courseById(scope, courseId));
    if (!course) {
      return { tool: 'course_content_check', period: null, organizationId: scope.organizationId, data: { found: false }, blocks: [], notes: ["That course isn't in your catalogue."] };
    }
    const ref = ctx.courses.add(course);
    const [lessons, readiness, assignments, ratings, firstPass, overdue, funnel, questionStats, listed, chunks, tokens] = await Promise.all([
      this.repository.courseLessons(scope, courseId),
      this.readiness.course(scope, courseId),
      this.insightsRepo.assignmentsFiltered(scope, {}),
      this.repository.courseRatings(scope, [courseId]),
      this.repository.firstAttemptPass(scope, [courseId]),
      this.repository.overdue(scope, [courseId]),
      this.repository.lessonFunnel(scope, courseId),
      this.repository.questionStats(scope, courseId),
      this.assessments.listByCourse(scope, courseId),
      this.repository.indexedChunks(scope, courseId),
      this.repository.lessonTokens(scope, courseId),
    ]);
    const lessonPub = new Map(lessons.map((l) => [l.id, l.public_id]));
    const lessonTitle = new Map(lessons.map((l) => [l.id, l.title]));
    const couldnt: Array<[string, string]> = [];

    // Outcomes.
    const mine = assignments.filter((a) => Number(a.course_id) === courseId);
    const done = mine.filter((a) => a.is_complete === true);
    const days = done
      .filter((a) => a.completed_at)
      .map((a) => Math.max(0, Math.round((Date.parse(String(a.completed_at)) - Date.parse(String(a.assigned_at))) / 86_400_000)));
    const ordered = lessons.filter((l) => Number(l.is_active) === 1 && Number(l.module_active ?? 1) === 1);
    const outcome = outcomeFindings({
      enrolled: mine.length,
      completed: done.length,
      medianDays: median(days),
      overdue: overdue.get(courseId) ?? null,
      firstPass: firstPass.get(courseId) ?? null,
      rating: ratings.get(courseId) ?? null,
      funnel: ordered.map((l) => ({ lessonId: l.id, title: l.title, done: funnel.get(l.id) ?? 0 })),
    });
    if (!outcome.checked) couldnt.push(['Outcomes', `Fewer than ${K_ANONYMITY} learners are enrolled, too few to judge.`]);
    if (!ratings.get(courseId)) couldnt.push(['Ratings', 'Fewer than 3 learners have rated the course.']);

    // Assessment health.
    const active = (listed.assessments as Array<{ id: number; is_active: number | boolean }>).filter((a) => Number(a.is_active) === 1 || a.is_active === true);
    const questions: QuestionInput[] = [];
    const statsById = new Map(questionStats.map((q) => [q.question_id, q]));
    for (const a of active) {
      const full = await this.assessments.getForAdmin(scope, Number(a.id)).catch(() => null);
      if (!full) continue;
      for (const q of full.questions as Array<{ id: number; question_text?: string; options?: Array<{ option_text?: string; is_correct?: number | boolean }> }>) {
        const stat = statsById.get(Number(q.id));
        const right = (q.options ?? []).filter((o) => Number(o.is_correct) === 1 || o.is_correct === true).map((o) => o.option_text ?? '').join(' ');
        const terms = keyTerms(`${q.question_text ?? ''} ${right}`);
        let covered: boolean | null = null;
        if (chunks > 0 && terms.length >= 2) covered = isCovered(await this.repository.bestTermMatch(scope, courseId, terms), terms.length);
        questions.push({
          questionId: Number(q.id),
          text: String(q.question_text ?? '').slice(0, 200),
          answers: stat?.answers ?? 0,
          correct: stat?.correct ?? 0,
          options: stat?.options ?? (q.options ?? []).length,
          unpicked: stat?.unpicked ?? 0,
          covered,
          lessonId: full.assessment.lesson_id ? Number(full.assessment.lesson_id) : null,
        });
      }
    }
    const qa = questionFindings(questions, active.length);
    if (active.length && !questions.some((q) => q.answers >= K_ANONYMITY)) couldnt.push(['Question difficulty', `No question has ${K_ANONYMITY} or more answers yet.`]);
    if (active.length && chunks === 0) couldnt.push(['Questions vs lessons', "The AI tutor hasn't read this course yet, so questions can't be compared with the lessons."]);

    // Content, from the tutor index.
    let content: ReturnType<typeof contentFindings> | null = null;
    if (chunks > 0 || readiness.lessons.some((l) => l.sources.length)) {
      const byId = new Map(lessons.map((l) => [l.id, l]));
      const inputs: ContentLessonInput[] = readiness.lessons.map((l) => {
        const row = byId.get(Number(l.lesson_id));
        const indexable = !['quiz', 'session'].includes(l.content_type) && !!row && Number(row.is_active) === 1 && Number(row.module_active ?? 1) === 1;
        const readable = l.sources.filter((x) => x.chunk_count > 0).length;
        const media = l.sources.find((x) => /minute/.test(String(x.readable_unit ?? '')) && x.readable_count);
        const textTokens = tokens.get(Number(l.lesson_id)) ?? 0;
        const estimated = media?.readable_count ? Number(media.readable_count) : textTokens > 0 ? Math.round((textTokens * 0.75) / 200) : null;
        return {
          lessonId: Number(l.lesson_id),
          title: l.title,
          contentType: l.content_type,
          minutes: row?.duration_minutes ? Number(row.duration_minutes) : null,
          indexable,
          readable,
          unreadable: l.sources.filter((x) => ['failed', 'unsupported', 'skipped_too_large'].includes(String(x.status))).length,
          hasCaptions: l.sources.some((x) => String(x.asset_ref).endsWith(':captions') && x.chunk_count > 0),
          estimatedMinutes: estimated,
        };
      });
      content = contentFindings(inputs);
    } else {
      couldnt.push(['Lesson content', "The AI tutor hasn't read this course yet (turn on the AI tutor to index it)."]);
    }
    couldnt.push(
      ['Links', 'Links inside lessons are not tested yet.'],
      ['Images', 'Alt text on images is not checked yet.'],
      ['Learning objectives', 'Courses have no objectives field to compare lessons with.'],
      ['Dates and reading level', 'Outdated dates and reading level are not checked yet.'],
    );

    const areas = [
      areaResult('outcomes', 'Outcomes', outcome.findings, outcome.evidence, outcome.checked),
      areaResult('assessments', 'Assessments', qa.findings, qa.evidence),
      areaResult('content', 'Content', content?.findings ?? [], content?.evidence ?? [], !!content),
    ];
    const all = [...outcome.findings, ...qa.findings, ...(content?.findings ?? [])];
    const fixes = topFixes(all);

    const data = {
      course: { ref, name: course.name },
      areas: areas.map((a) => ({ area: a.label, status: a.status ? STATUS_LABEL[a.status] : 'Not checked', evidence: a.evidence })),
      top_fixes: fixes.map((f) => ({ fix: f.text, severity: STATUS_LABEL[f.severity], lesson: f.lessonId ? lessonTitle.get(f.lessonId) ?? null : null })),
      flagged_questions: qa.flagged.slice(0, 10).map((q) => ({ question: q.text, issue: q.issue, answers: q.answers })),
      could_not_check: couldnt.map(([what, why]) => `${what}: ${why}`),
    };
    const coursePub = course.public_id;
    const link = (id: number | null | undefined) => (id && lessonPub.get(id) ? { lesson_id: lessonPub.get(id)!, course_id: coursePub } : null);
    const blocks: DraftBlock[] = [
      {
        type: 'kpi',
        title: `Course quality: ${course.name}`,
        source: { tool: 'course_content_check', period: null },
        items: areas.map((a): KpiItem => ({
          label: a.label,
          value: a.status ? STATUS_LABEL[a.status] : 'Not checked',
          ...(a.status ? { status: a.status } : {}),
          detail: a.evidence.slice(0, 2).join('; ') || undefined,
        })),
      },
      {
        type: 'table',
        title: 'Top fixes',
        source: { tool: 'course_content_check', period: null },
        columns: ['Fix', 'Priority', 'Lesson'],
        rows: fixes.length ? fixes.map((f) => [f.text, STATUS_LABEL[f.severity], f.lessonId ? lessonTitle.get(f.lessonId) ?? '—' : '—']) : [['Nothing to fix from what we could check', 'Good', '—']],
        row_links: fixes.length ? fixes.map((f) => link(f.lessonId)) : [null],
      },
    ];
    if (qa.flagged.length) {
      blocks.push({
        type: 'table',
        title: 'Questions to review',
        source: { tool: 'course_content_check', period: null },
        columns: ['Question', 'Issue', 'Answers'],
        rows: qa.flagged.slice(0, 20).map((q) => [q.text, q.issue, q.answers]),
        row_links: qa.flagged.slice(0, 20).map((q) => link(q.lessonId)),
      });
    }
    blocks.push({
      type: 'table',
      title: "What we couldn't check",
      source: { tool: 'course_content_check', period: null },
      columns: ['Check', 'Why'],
      rows: couldnt,
    });
    return { tool: 'course_content_check', period: null, organizationId: scope.organizationId, data, blocks, notes: [] };
  }

  /* ─────────────────────────── engagement_patterns ──────────────────────── */

  /**
   * When and how regularly people learn (doc 06 §5 signals): lesson
   * completions by weekday and part of day, active weeks out of the last four,
   * the monthly learning-hours trend, overdue load and 30-day inactivity.
   * Counts only; a named department under five people is left out.
   */
  private async engagementPatterns(call: ValidCall, ctx: RunContext): Promise<ToolRun> {
    const { scope } = ctx;
    const label = this.label(call);
    const notes: string[] = [];
    const w = reportWindow(call.period.window, undefined, call.period.range);
    let departments = call.departments;
    if (departments.length) {
      const learners = await this.insightsRepo.learnersFiltered(scope, {});
      const size = (d: string) => learners.filter((l) => (l.department ?? '') === d).length;
      const { kept, hidden } = splitSmallGroups(departments, size);
      if (hidden.length) notes.push(smallGroupNote(hidden.length, 'department'));
      departments = kept;
      if (!kept.length) {
        return { tool: 'engagement_patterns', period: label, organizationId: scope.organizationId, data: { available: false }, blocks: [], notes };
      }
    }
    const [times, weeks, trend, dash, inactivity] = await Promise.all([
      this.repository.learningTimes(scope, w.from, w.to, departments),
      this.repository.activeWeeks(scope, departments),
      this.engagement.orgTrend(scope, 'monthly'),
      this.analytics.dashboard(scope),
      this.intel.inactivity(scope, 30),
    ]);
    if (departments.length) notes.push('The hours trend, overdue load and inactivity are for the whole organisation.');
    const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const weekdays = DAYS.map((d, i) => ({ day: d, completions: times.weekdays.find((x) => x.dow === i + 1)?.n ?? 0 }));
    const totalCompletions = weekdays.reduce((a, d) => a + d.completions, 0);
    const parts = ['morning', 'afternoon', 'evening'].map((p) => ({ part: p, completions: times.dayparts.find((x) => x.part === p)?.n ?? 0 }));
    const weekBuckets = [0, 1, 2, 3, 4].map((n) => ({ weeks: n, learners: weeks.find((x) => x.weeks === n)?.learners ?? 0 }));
    const learnersCounted = weekBuckets.reduce((a, b) => a + b.learners, 0);
    const series = trend.series.slice(-6);
    const data = {
      period: label,
      scope: departments.length ? departments : 'whole organisation',
      lesson_completions: totalCompletions,
      by_weekday: weekdays,
      by_time_of_day: parts,
      habit_last_4_weeks: {
        learners: learnersCounted,
        active_every_week: weekBuckets[4].learners,
        active_2_or_3_weeks: weekBuckets[2].learners + weekBuckets[3].learners,
        active_1_week: weekBuckets[1].learners,
        not_active: weekBuckets[0].learners,
      },
      learning_hours_by_month: series.map((p) => ({ month: p.label, hours: Math.round(p.learningHours * 10) / 10 })),
      overdue_assignments: dash.headline.overdue,
      assignments: dash.headline.assigned,
      inactive_30_days: { inactive: inactivity.inactive, of_learners: inactivity.total },
    };
    if (totalCompletions === 0) notes.push('No lessons were completed in this period, so there is no pattern of days and times yet.');
    const src = { tool: 'engagement_patterns' as const, period: label };
    const blocks: DraftBlock[] = [
      {
        type: 'kpi',
        title: 'Learning habits',
        source: src,
        items: [
          { label: 'Lesson completions', value: totalCompletions },
          { label: 'Learned every week (last 4)', value: `${pct(weekBuckets[4].learners, learnersCounted)}%` },
          { label: 'Not active (last 4 weeks)', value: `${pct(weekBuckets[0].learners, learnersCounted)}%` },
          { label: 'Inactive 30 days', value: inactivity.inactive },
          { label: 'Overdue assignments', value: dash.headline.overdue },
        ],
      },
      {
        type: 'chart', chart: 'bar', title: 'Lesson completions by weekday', source: src,
        labels: weekdays.map((d) => d.day.slice(0, 3)), series: [{ name: 'Completions', data: weekdays.map((d) => d.completions) }], unit: '',
      },
      {
        type: 'chart', chart: 'bar', title: 'Lesson completions by time of day', source: src,
        labels: ['Morning', 'Afternoon', 'Evening'], series: [{ name: 'Completions', data: parts.map((p) => p.completions) }], unit: '',
      },
      {
        type: 'chart', chart: 'line', title: 'Learning hours by month', source: { tool: 'engagement_patterns', period: null },
        labels: series.map((p) => p.label), series: [{ name: 'Learning hours', data: series.map((p) => Math.round(p.learningHours * 10) / 10) }], unit: 'h',
      },
    ];
    return { tool: 'engagement_patterns', period: label, organizationId: scope.organizationId, data, blocks, notes };
  }

  /* ─────────────────────────── motivation_playbook ──────────────────────── */

  /** The fixed, reviewed practices (doc 06 §5) for a goal; switched-off features are left out. */
  private async motivationPlaybook(call: ValidCall, ctx: RunContext): Promise<ToolRun> {
    const practices = playbookFor(call.goal ?? 'general', ctx.features);
    const data = {
      goal: call.goal ?? 'general',
      practices: practices.map((p) => ({ practice: p.practice, how: p.how, use_this_signal: p.signal })),
      never: PLAYBOOK_NEVER,
      ...(ctx.features.community ? {} : { note: 'Community is switched off for this organisation.' }),
    };
    return {
      tool: 'motivation_playbook', period: null, organizationId: ctx.scope.organizationId, data,
      blocks: [{
        type: 'table',
        title: 'Practices that help',
        source: { tool: 'motivation_playbook', period: null },
        columns: ['Practice', 'How'],
        rows: practices.map((p) => [p.practice, p.how]),
      }],
      notes: [],
    };
  }

  /* ───────────────────────────── course_metrics ─────────────────────────── */

  private async courseMetrics(call: ValidCall, ctx: RunContext, tool: 'course_metrics' | 'comparison_report'): Promise<ToolRun> {
    const { scope } = ctx;
    const label = this.label(call);
    const notes: string[] = [];
    const w = reportWindow(call.period.window, undefined, call.period.range);
    let ids = call.courseIds;
    if (!ids.length || call.allCourses) {
      ids = ctx.catalogue.filter((c) => c.enrolled > 0).slice(0, 20).map((c) => c.id);
      if (ctx.catalogue.filter((c) => c.enrolled > 0).length > 20) notes.push('Showing the 20 courses with the most enrolments.');
    }
    if (!ids.length) {
      return { tool, period: label, organizationId: scope.organizationId, data: { courses: [] }, blocks: [], notes: ['No course has enrolments yet.'] };
    }
    const [assignments, ratings, firstPass, overdue, effectiveness] = await Promise.all([
      this.insightsRepo.assignmentsFiltered(scope, {}),
      this.repository.courseRatings(scope, ids),
      this.repository.firstAttemptPass(scope, ids),
      this.repository.overdue(scope, ids),
      this.intel.courseEffectiveness(scope),
    ]);
    const effById = new Map(effectiveness.map((e) => [Number(e.course_id), e]));
    let small = 0;
    const rows = ids.map((id) => {
      const course = ctx.courses.course(id) ?? this.catalogueCourse(ctx, id, effById.get(id)?.name ?? `Course ${id}`);
      const ref = ctx.courses.add(course);
      const mine = assignments.filter((a) => Number(a.course_id) === id && (w.key === 'all' || within(activityAt(a), w)));
      const done = mine.filter((a) => a.is_complete === true);
      const days = done
        .filter((a) => a.completed_at)
        .map((a) => Math.max(0, Math.round((Date.parse(String(a.completed_at)) - Date.parse(String(a.assigned_at))) / 86_400_000)));
      const od = overdue.get(id);
      const fp = firstPass.get(id);
      const rating = ratings.get(id);
      const eff = effById.get(id);
      const enough = mine.length >= K_ANONYMITY;
      if (!enough) small++;
      return {
        ref,
        name: course.name,
        enrolled: mine.length,
        completed: enough ? done.length : null,
        completion_rate: enough ? pct(done.length, mine.length) : null,
        median_days_to_complete: enough ? median(days) : null,
        overdue_share: od && od.withDue >= K_ANONYMITY ? pct(od.overdue, od.withDue) : null,
        first_attempt_pass_rate: fp && fp.learners >= K_ANONYMITY ? pct(fp.firstPass, fp.learners) : null,
        avg_rating: rating?.avg ?? null,
        rating_responses: rating?.responses ?? null,
        has_assessment: eff ? Number(eff.assessments) > 0 : null,
      };
    });
    if (small) notes.push(`${small} course${small === 1 ? ' has' : 's have'} fewer than ${K_ANONYMITY} learners in this period, so only enrolments are shown for ${small === 1 ? 'it' : 'them'}.`);
    notes.push('Ratings are shown only with at least 3 responses; overdue share is as of today; first-attempt pass rate is all time.');

    const show = (v: number | null, unit = '') => (v === null ? '—' : `${v}${unit}`);
    const blocks: DraftBlock[] = [
      {
        type: 'table',
        title: tool === 'comparison_report' ? 'Courses compared' : 'Course metrics',
        source: { tool, period: label },
        columns: ['Course', 'Enrolled', 'Completion', 'Median days', 'Overdue', 'First-attempt pass', 'Rating'],
        rows: rows.map((r) => [
          r.name, r.enrolled, show(r.completion_rate, '%'), show(r.median_days_to_complete), show(r.overdue_share, '%'),
          show(r.first_attempt_pass_rate, '%'), r.avg_rating === null ? '—' : `${r.avg_rating} (${r.rating_responses})`,
        ]),
        note: small ? notes[0] : null,
      },
      {
        type: 'chart',
        chart: 'bar',
        title: 'Completion rate by course',
        source: { tool, period: label },
        labels: rows.filter((r) => r.completion_rate !== null).map((r) => r.name),
        series: [{ name: 'Completion rate', data: rows.filter((r) => r.completion_rate !== null).map((r) => r.completion_rate as number) }],
        unit: '%',
      },
    ];
    const data = { period: label, courses: rows };
    return { tool, period: label, organizationId: scope.organizationId, data, blocks, notes };
  }
}

/** Assign `b1`, `b2`, … in order. */
export function numberBlocks(drafts: DraftBlock[], start = 1): Block[] {
  return drafts.map((b, i) => ({ ...b, id: `b${start + i}` }) as Block);
}

export { REPORT_TYPES };
export type { KpiItem };
