/**
 * The assistant's tool catalogue v1 (v2 docs/ai-tutor/06 §2) and the
 * server-side validation of a model's plan. Pure: the plan is checked against
 * the catalogue schema and the admin's permissions (A2) before anything runs;
 * only references the server issued (course `C3`, person `P-2`) and names from
 * the organisation's own lists survive.
 */
import type { Permission } from '@/common/permissions';
import { RangeRuleError } from '@/modules/progress-range/range';
import { COMPARISON_METRICS, GROUP_BY, REPORT_TYPES } from '@/modules/reports/insights.service';
import { resolveReportRange } from '@/modules/reports/periods.util';

export const TOOL_NAMES = [
  'org_overview',
  'group_report',
  'comparison_report',
  'course_metrics',
  'course_list',
  'mandatory_progress',
  'individual_report',
  'course_content_check',
  'engagement_patterns',
  'motivation_playbook',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** At most this many tool calls per question (§2 step 1). */
export const MAX_TOOLS = 4;

/**
 * Each tool needs the permission of the page it stands for (A2). The outer
 * array is "any of"; an empty array means no permission (the fixed playbook).
 */
export const TOOL_PERMISSIONS: Record<ToolName, Permission[]> = {
  org_overview: ['view_dashboard'],
  group_report: ['view_reports'],
  comparison_report: ['view_reports'],
  course_metrics: ['view_reports'],
  course_list: ['view_reports', 'manage_courses', 'upload_content'],
  mandatory_progress: ['view_reports'],
  individual_report: ['view_reports'],
  course_content_check: ['manage_courses', 'upload_content'],
  engagement_patterns: ['view_reports'],
  motivation_playbook: [],
};

/** What each tool stands for, in the admin's words (for "you can't see …"). */
export const TOOL_PAGES: Record<ToolName, string> = {
  org_overview: 'the dashboard',
  group_report: 'Reports',
  comparison_report: 'Reports',
  course_metrics: 'Reports',
  course_list: 'courses',
  mandatory_progress: 'Reports',
  individual_report: 'Reports (one person)',
  course_content_check: 'course editing',
  engagement_patterns: 'Analytics',
  motivation_playbook: 'the playbook',
};

/** Report periods: the Reports page's windows plus this quarter and three rolling ones the server turns into dates. `quarter` is the LAST full quarter. */
export const PERIODS = ['month', 'this_quarter', 'quarter', 'year', 'all', 'custom', 'last_30_days', 'last_90_days', 'last_12_months'] as const;
export type PeriodKey = (typeof PERIODS)[number];

export const GROUP_METRICS = REPORT_TYPES.map((t) => t.key) as string[];
export const COMPARE_METRICS = COMPARISON_METRICS.map((m) => m.key) as string[];
export const COMPARE_BY = ['department', 'location', 'level', 'course'] as const;
export const GROUP_BY_KEYS = GROUP_BY.map((g) => g.key) as string[];
export const PLAYBOOK_GOALS = ['finish_mandatory', 'build_habit', 'recognise', 're_engage', 'general'] as const;
export type PlaybookGoal = (typeof PLAYBOOK_GOALS)[number];

/** One tool call as the plan model writes it: every field present, unused ones null (strict JSON schema). */
export interface RawToolCall {
  name?: unknown;
  period?: unknown;
  from?: unknown;
  to?: unknown;
  departments?: unknown;
  locations?: unknown;
  levels?: unknown;
  metrics?: unknown;
  compare_previous?: unknown;
  group_by?: unknown;
  by?: unknown;
  members?: unknown;
  course_refs?: unknown;
  person_ref?: unknown;
  goal?: unknown;
}

export interface Period {
  key: PeriodKey;
  /** The window key the report services take. */
  window: string;
  range: { from: string; to: string } | null;
}

export interface ValidCall {
  name: ToolName;
  period: Period;
  departments: string[];
  locations: string[];
  levels: string[];
  metrics: string[];
  comparePrevious: boolean;
  groupBy: string | null;
  by: (typeof COMPARE_BY)[number] | null;
  members: string[];
  courseIds: number[];
  allCourses: boolean;
  personId: number | null;
  personRef: string | null;
  goal: PlaybookGoal;
}

export interface PlanContext {
  permissions: ReadonlySet<string>;
  /** `C1` → course id, only courses the admin's org can read. */
  courseRefs: ReadonlyMap<string, number>;
  /** `P-1` → person id, only people of this org named in the question. */
  personRefs: ReadonlyMap<string, number>;
  departments: readonly string[];
  locations: readonly string[];
  levels: readonly string[];
  /** India day, YYYY-MM-DD. */
  today: string;
}

export interface PlanOutcome {
  calls: ValidCall[];
  /** Tools the admin may not use, or calls that failed validation: shown to the admin and the model (A2, A14). */
  refused: { tool: string; reason: string }[];
  notes: string[];
}

export function hasToolPermission(tool: ToolName, permissions: ReadonlySet<string>): boolean {
  const need = TOOL_PERMISSIONS[tool];
  return need.length === 0 || need.some((p) => permissions.has(p));
}

/** The tools this admin may use (A2: a restricted role gets a smaller catalogue). */
export function allowedTools(permissions: ReadonlySet<string>): ToolName[] {
  return TOOL_NAMES.filter((t) => hasToolPermission(t, permissions));
}

function strings(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, max);
}

/** Case-insensitive match against the org's own list; unknown names are reported, never used. */
function matchList(asked: string[], list: readonly string[], what: string, notes: string[]): string[] {
  const out: string[] = [];
  for (const a of asked) {
    const hit = list.find((x) => x.toLowerCase() === a.toLowerCase());
    if (hit) {
      if (!out.includes(hit)) out.push(hit);
    } else {
      notes.push(`There is no ${what} called "${a.slice(0, 60)}" in your organisation.`);
    }
  }
  return out;
}

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The model's period → what the report services take. Bad custom dates throw RangeRuleError. */
export function resolvePeriod(raw: { period?: unknown; from?: unknown; to?: unknown }, today: string, fallback: PeriodKey = 'year'): Period {
  const key = (PERIODS as readonly string[]).includes(String(raw.period)) ? (raw.period as PeriodKey) : fallback;
  if (key === 'last_30_days' || key === 'last_90_days' || key === 'last_12_months') {
    const days = key === 'last_30_days' ? 29 : key === 'last_90_days' ? 89 : 364;
    return { key, window: 'custom', range: { from: addDays(today, -days), to: today } };
  }
  if (key === 'this_quarter') {
    const [y, m] = today.split('-').map(Number);
    const start = `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
    return { key, window: 'custom', range: { from: start, to: today } };
  }
  if (key === 'custom') {
    const range = resolveReportRange(
      typeof raw.from === 'string' ? raw.from : null,
      typeof raw.to === 'string' ? raw.to : null,
      today,
    );
    return { key, window: 'custom', range };
  }
  return { key, window: key, range: null };
}

/**
 * Validate the plan: known tool, permission, typed parameters, server-issued
 * references only, at most `MAX_TOOLS`, no duplicates.
 */
export function validatePlan(rawTools: unknown, ctx: PlanContext): PlanOutcome {
  const calls: ValidCall[] = [];
  const refused: PlanOutcome['refused'] = [];
  const notes: string[] = [];
  const list = Array.isArray(rawTools) ? (rawTools as RawToolCall[]) : [];
  const seen = new Set<string>();

  for (const raw of list.slice(0, MAX_TOOLS * 2)) {
    if (calls.length >= MAX_TOOLS) break;
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name ?? '') as ToolName;
    if (!(TOOL_NAMES as readonly string[]).includes(name)) {
      refused.push({ tool: String(raw.name ?? '').slice(0, 40), reason: 'not a tool the assistant has' });
      continue;
    }
    if (!hasToolPermission(name, ctx.permissions)) {
      refused.push({ tool: name, reason: `your role can't open ${TOOL_PAGES[name]}` });
      continue;
    }
    let period: Period;
    try {
      period = resolvePeriod(raw, ctx.today);
    } catch (error) {
      if (error instanceof RangeRuleError) {
        refused.push({ tool: name, reason: error.message });
        continue;
      }
      throw error;
    }
    const callNotes: string[] = [];
    const departments = matchList(strings(raw.departments, 6), ctx.departments, 'department', callNotes);
    const locations = matchList(strings(raw.locations, 6), ctx.locations, 'location', callNotes);
    const levels = matchList(strings(raw.levels, 6), ctx.levels, 'job level', callNotes);

    const refs = strings(raw.course_refs, 12).map((r) => r.toUpperCase());
    const allCourses = refs.includes('ALL');
    const courseIds: number[] = [];
    for (const r of refs) {
      if (r === 'ALL') continue;
      const id = ctx.courseRefs.get(r);
      if (id === undefined) callNotes.push(`Course reference ${r.slice(0, 10)} is not one of your courses.`);
      else if (!courseIds.includes(id)) courseIds.push(id);
    }

    const call: ValidCall = {
      name,
      period,
      departments,
      locations,
      levels,
      metrics: [],
      comparePrevious: raw.compare_previous === true,
      groupBy: null,
      by: null,
      members: [],
      courseIds,
      allCourses,
      personId: null,
      personRef: null,
      goal: 'general',
    };

    if (name === 'group_report') {
      const m = strings(raw.metrics, 8).filter((x) => GROUP_METRICS.includes(x));
      call.metrics = m.length ? [...new Set(m)] : ['completion', 'hours'];
      const g = typeof raw.group_by === 'string' ? raw.group_by : null;
      call.groupBy = g && GROUP_BY_KEYS.includes(g) ? g : null;
      const asked = strings(raw.departments, 6).length + strings(raw.locations, 6).length + strings(raw.levels, 6).length;
      if (asked > 0 && departments.length + locations.length + levels.length === 0) {
        refused.push({ tool: name, reason: callNotes[0] ?? 'none of those groups exist' });
        continue;
      }
    } else if (name === 'comparison_report') {
      const by = String(raw.by ?? '');
      if (!(COMPARE_BY as readonly string[]).includes(by)) {
        refused.push({ tool: name, reason: 'compare by department, location, job level or course' });
        continue;
      }
      call.by = by as ValidCall['by'];
      const m = strings(raw.metrics, 6).filter((x) => COMPARE_METRICS.includes(x));
      call.metrics = m.length ? [...new Set(m)] : ['completion', 'hours'];
      const members = strings(raw.members, 12);
      if (call.by === 'course') {
        // Members are course references; the course list above was read from course_refs or members.
        for (const r of members.map((x) => x.toUpperCase())) {
          const id = ctx.courseRefs.get(r);
          if (id !== undefined && !call.courseIds.includes(id)) call.courseIds.push(id);
        }
      } else {
        const listFor = call.by === 'department' ? ctx.departments : call.by === 'location' ? ctx.locations : ctx.levels;
        call.members = matchList(members, listFor, call.by === 'level' ? 'job level' : by, callNotes);
        if (members.length && !call.members.length) {
          refused.push({ tool: name, reason: callNotes[0] ?? 'none of those groups exist' });
          continue;
        }
      }
    } else if (name === 'mandatory_progress') {
      const g = typeof raw.group_by === 'string' ? raw.group_by : null;
      call.groupBy = g && GROUP_BY_KEYS.includes(g) ? g : 'department';
    } else if (name === 'course_list') {
      if (call.courseIds.length > 3) {
        call.courseIds = call.courseIds.slice(0, 3);
        callNotes.push('Lessons are listed for up to 3 courses at a time.');
      }
      call.allCourses = !call.courseIds.length;
    } else if (name === 'course_metrics') {
      if (!call.allCourses && !call.courseIds.length) call.allCourses = true;
    } else if (name === 'individual_report') {
      const ref = typeof raw.person_ref === 'string' ? raw.person_ref.trim().toUpperCase() : '';
      const id = ctx.personRefs.get(ref);
      if (id === undefined) {
        refused.push({ tool: name, reason: 'I could not tell which person you mean; use their full name as it appears in Spectra' });
        continue;
      }
      call.personId = id;
      call.personRef = ref;
    } else if (name === 'course_content_check') {
      if (call.courseIds.length !== 1) {
        refused.push({ tool: name, reason: call.courseIds.length ? 'check one course at a time' : 'name the course to check' });
        continue;
      }
    } else if (name === 'motivation_playbook') {
      const g = String(raw.goal ?? 'general');
      call.goal = (PLAYBOOK_GOALS as readonly string[]).includes(g) ? (g as PlaybookGoal) : 'general';
    }

    const key = JSON.stringify({ ...call, period: call.period });
    if (seen.has(key)) continue;
    seen.add(key);
    notes.push(...callNotes);
    calls.push(call);
  }
  return { calls, refused, notes: [...new Set(notes)] };
}

/* ───────────────────── context.report ("Ask about this" on Reports / Analytics) ───────────────────── */

/** Where the filters came from: the three Reports tabs, or Analytics. */
export const REPORT_CONTEXT_SCOPES = ['group', 'comparison', 'individual', 'analytics'] as const;
/** The Reports windows and the Analytics periods. */
export const REPORT_CONTEXT_WINDOWS = ['month', 'quarter', 'year', 'all', 'custom', 'weekly', 'monthly', 'quarterly', 'yearly'] as const;
export const REPORT_CONTEXT_METRICS = [...new Set([...GROUP_METRICS, ...COMPARE_METRICS])];
export const REPORT_CONTEXT_GROUP_BY = GROUP_BY_KEYS;

export interface ReportContext {
  scope?: string | null;
  window?: string | null;
  from?: string | null;
  to?: string | null;
  departments?: string[] | null;
  locations?: string[] | null;
  levels?: string[] | null;
  metrics?: string[] | null;
  group_by?: string | null;
}

const WINDOW_WORDS: Record<string, string> = {
  month: 'this month', quarter: 'last quarter', year: 'this year', all: 'all time',
};
/** Analytics' weekly / monthly / … is how its charts are bucketed, never the period to report on. */
const CHART_STEPS = ['weekly', 'monthly', 'quarterly', 'yearly'];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * One server-written line describing the report on the admin's screen, for the
 * planner (a hint, fenced as data like the context course). Values are
 * re-checked here even after the DTO: only known keys, and names kept only when
 * they are on the org's own department / location / level lists, so a person's
 * name or id can never ride along. Null when nothing usable is left.
 */
export function reportContextHint(
  report: ReportContext | null | undefined,
  lists: { departments: readonly string[]; locations: readonly string[]; levels: readonly string[] },
): string | null {
  if (!report || typeof report !== 'object') return null;
  const known = (values: unknown, list: readonly string[]) => {
    if (!Array.isArray(values)) return [];
    const byLower = new Map(list.map((x) => [x.toLowerCase(), x]));
    return [...new Set(values.slice(0, 20).map((v) => (typeof v === 'string' ? byLower.get(v.trim().toLowerCase()) : undefined)).filter((v): v is string => !!v))];
  };
  const parts: string[] = [];
  const scope = (REPORT_CONTEXT_SCOPES as readonly string[]).includes(String(report.scope)) ? String(report.scope) : null;
  const window = (REPORT_CONTEXT_WINDOWS as readonly string[]).includes(String(report.window)) ? String(report.window) : null;
  if (window === 'custom' || (!window && report.from)) {
    if (ISO_DAY.test(String(report.from)) && ISO_DAY.test(String(report.to)) && String(report.from) <= String(report.to)) {
      parts.push(`period ${report.from} to ${report.to}`);
    }
  } else if (window && CHART_STEPS.includes(window)) parts.push(`charts drawn ${window} (a display setting, not a period)`);
  else if (window) parts.push(`period ${WINDOW_WORDS[window]}`);
  const departments = known(report.departments, lists.departments);
  const locations = known(report.locations, lists.locations);
  const levels = known(report.levels, lists.levels);
  if (departments.length) parts.push(`departments ${departments.join(', ')}`);
  if (locations.length) parts.push(`locations ${locations.join(', ')}`);
  if (levels.length) parts.push(`job levels ${levels.join(', ')}`);
  const metrics = Array.isArray(report.metrics) ? [...new Set(report.metrics.filter((m) => REPORT_CONTEXT_METRICS.includes(String(m))))].slice(0, 10) : [];
  if (metrics.length) parts.push(`metrics ${metrics.join(', ')}`);
  if (report.group_by && REPORT_CONTEXT_GROUP_BY.includes(String(report.group_by))) parts.push(`grouped by ${String(report.group_by).replace(/_/g, ' ')}`);
  if (!parts.length && !scope) return null;
  const what = scope === 'analytics' ? 'Analytics' : scope ? `a ${scope} report` : 'a report';
  return `The admin is looking at ${what}${parts.length ? ` with ${parts.join('; ')}` : ''}. Use these filters when the question does not name others.`;
}
