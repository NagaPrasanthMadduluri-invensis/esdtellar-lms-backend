import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';
import { courseProgressPct } from '@/modules/learner/course-status';
import { LearnerService } from '@/modules/learner/learner.service';
import {
  LearningHoursService,
  type WindowMinutes,
} from '@/modules/learning-hours/learning-hours.service';
import { today as todayKey } from '@/modules/learning-hours/periods';

import {
  ProgressRangeRepository,
  type CourseRangeFactsRow,
  type JourneyStepRow,
  type SessionInRangeRow,
} from './progress-range.repository';
import {
  addDays,
  bucketsFor,
  daysInclusive,
  dueInRange,
  longestRun,
  overdueInRange,
  previousWindow,
  rangeGoalMinutes,
  RangeRuleError,
  resolveRange,
  rowAttention,
  weeksOverlapping,
  type DayRange,
  type DueStep,
} from './range';
import { indiaDayOf } from '@/tz';

/** Who the payload is for: the learner themselves, or what a manager sees. */
export type ProgressView = 'self' | 'manager';

/** Why a figure is null for a past range. Keys match `notAvailable`. */
export const NOT_AVAILABLE = {
  pctAtEnd: 'Progress part-way through a past range is not stored for interactive (SCORM) courses.',
  lockHistory: 'Whether a course was locked or waiting for L&D during the range is not stored.',
  dueDateEdits:
    'Due dates an Admin changed by editing keep only the current date; overdue uses the current due date and approved requests for more time.',
} as const;

const SESSION_TYPES: Record<string, string> = {
  ILT: 'in_person',
  Virtual: 'virtual',
  Webinar: 'webinar',
};

const ATTENDED = new Set(['present', 'late', 'partial']);
const MISSED = new Set(['absent', 'excused']);

/** The India day of a stored timestamp or date, or null. */
function dayOf(value: string | null | undefined): string | null {
  return typeof value === 'string' ? indiaDayOf(value) : null;
}

const inRange = (day: string | null, from: string, to: string) =>
  day !== null && day >= from && day <= to;

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/** A course's due dates over time: each approved extension's old date, then the current one. */
export function dueHistoryOf(
  history: CourseRangeFactsRow['due_history'],
  currentDue: string | null,
): DueStep[] {
  const steps: DueStep[] = [];
  for (const entry of history ?? []) {
    const due = dayOf(entry?.due ?? null);
    if (due) steps.push({ due, replacedOn: dayOf(entry?.decided ?? null) });
  }
  const current = dayOf(currentDue);
  if (current) steps.push({ due: current, replacedOn: null });
  return steps;
}

/** One session's status for the range: attended, missed, or still booked. */
export function sessionStatus(
  attendance: string | null,
  lastDay: string,
  today: string,
): 'attended' | 'missed' | 'booked' {
  if (attendance && ATTENDED.has(attendance)) return 'attended';
  if (attendance && MISSED.has(attendance)) return 'missed';
  return lastDay < today ? 'missed' : 'booked';
}

/**
 * My progress by date range (0100): every section for one range, built from
 * one set of facts so no two sections can disagree.
 *
 * Course rows are `GET /learner/courses` rows (LearnerService, the one
 * definition of a course's state) with a `range` object added; minutes come
 * from LearningHoursService (the one definition of an hour). This service
 * only cuts those to the range and adds the range-only facts from its own
 * repository. Nothing dated outside the range is returned, except what the
 * contract calls current: a course row's state now and the all-time hours.
 */
@Injectable()
export class ProgressRangeService {
  constructor(
    private readonly repository: ProgressRangeRepository,
    private readonly learner: LearnerService,
    private readonly hours: LearningHoursService,
  ) {}

  /** A checked range, or a 422 `{ code, message, errors }`. */
  resolve(from: string | null | undefined, to: string | null | undefined): DayRange {
    try {
      return resolveRange(from, to, todayKey());
    } catch (error) {
      if (error instanceof RangeRuleError) {
        throw new UnprocessableEntityException({
          message: error.message,
          code: error.code,
          errors: error.errors,
        });
      }
      throw error;
    }
  }

  /** `GET /learner/progress/range`: the signed-in learner's own progress. */
  async forLearner(
    scope: OrgScope,
    userId: number,
    query: { from?: string; to?: string; view?: string },
  ) {
    const range = this.resolve(query.from, query.to);
    return this.build(scope, userId, range.from, range.to, query.view === 'manager' ? 'manager' : 'self');
  }

  /**
   * The whole payload for one learner and one already-checked range. A
   * manager's view (and every share) gets `hours.dept.peers: null`: other
   * learners' names and minutes are for the learner's own page only.
   */
  async build(
    scope: OrgScope,
    learnerId: number,
    from: string,
    to: string,
    view: ProgressView,
  ) {
    const today = todayKey();
    const days = daysInclusive(from, to);
    const previous = previousWindow(from, to);

    const [
      me,
      courseList,
      facts,
      window,
      byUser,
      allTimeMinutes,
      certificates,
      streak,
      weekly,
      orgGoal,
      gained,
      steps,
      sessionRows,
      engagement,
      profiles,
    ] = await Promise.all([
      this.repository.learnerAndOrg(scope, learnerId),
      this.learner.courses(scope, learnerId),
      this.repository.courseRangeFacts(scope, learnerId, from, to),
      this.hours.learnerMinutesInWindow(scope, learnerId, previous.from, to),
      this.hours.minutesByUserInRange(scope, from, to),
      this.hours.learnerAllTimeMinutes(scope, learnerId),
      this.repository.certificatesIssued(scope, learnerId, from, to),
      this.learner.streakNow(scope, learnerId),
      this.learner.weeklyGoal(scope, learnerId),
      this.learner.orgGoal(scope),
      this.repository.skillsGained(scope, learnerId, from, to),
      this.repository.journeySteps(scope, learnerId),
      this.repository.sessionsInRange(scope, learnerId, from, to),
      this.repository.engagementDays(scope, learnerId, from, to),
      this.repository.learnerProfiles(scope),
    ]);
    if (!me) throw new NotFoundException('Learner not found');

    /* ── Minutes: one row set, rounded once per row so every split adds up ── */
    const rows: WindowMinutes[] = window.map((r) => ({ ...r, minutes: Math.round(r.minutes) }));
    const current = rows.filter((r) => r.minutes > 0 && r.day >= from && r.day <= to);
    const minutesOn = (start: string, end: string) =>
      sum(current.filter((r) => r.day >= start && r.day <= end).map((r) => r.minutes));
    const minutesForCourse = (courseId: number | null) =>
      courseId === null ? 0 : sum(current.filter((r) => r.courseId === courseId).map((r) => r.minutes));
    const minutes = sum(current.map((r) => r.minutes));
    // Imported history (0132) counts in the minutes above, never as a learning
    // day or toward a week's goal (lead decision 2026-12-14, after D1).
    const learning = current.filter((r) => !r.imported);
    const learnedDays = [...new Set(learning.map((r) => r.day))];
    const goalMinutesOn = (start: string, end: string) =>
      sum(learning.filter((r) => r.day >= start && r.day <= end).map((r) => r.minutes));

    /* ── Course rows ── */
    const factsByEnrollment = new Map(facts.map((f) => [Number(f.enrollment_id), f]));
    const completionByCourse = new Map<number, string | null>();
    for (const c of courseList.courses) {
      completionByCourse.set(Number(c.course.id), dayOf(c.completedAt));
    }

    const courses = courseList.courses.flatMap((c) => {
      const f = factsByEnrollment.get(Number(c.enrollmentId));
      if (!f) return [];
      const completionDay = dayOf(c.completedAt);
      const assignedDay = dayOf(f.assigned_day) ?? dayOf(c.assignedAt) ?? from;
      const assignedByTo = assignedDay <= to;
      const active = assignedByTo && (completionDay === null || completionDay >= from);
      const completed = inRange(completionDay, from, to);
      const minutesInRange = minutesForCourse(Number(c.course.id));
      const worked = Boolean(f.worked) || minutesInRange > 0;
      const history = dueHistoryOf(f.due_history, c.dueDate ?? null);
      const overdue = assignedByTo && overdueInRange(history, completionDay, from, to);
      const dueRaw = assignedByTo && dueInRange(history, completionDay, from, to);
      const due = dueRaw && !overdue;
      const notPassed = Boolean(f.failed_in_range) && !f.passed_by_to;
      const inProgress = active && worked && (completionDay === null || completionDay > to);

      if (!(active || worked || dueRaw || completed)) return [];

      const passMark = c.passingScore ?? null;
      const score =
        f.best_in_range !== null && f.best_in_range !== undefined
          ? { value: Number(f.best_in_range), kind: 'assessment' as const, passMark, passed: Boolean(f.passed_in_range) }
          : f.scorm_best_in_range !== null && f.scorm_best_in_range !== undefined
            ? { value: Number(f.scorm_best_in_range), kind: 'interactive' as const, passMark: null, passed: null }
            : null;

      const range = {
        active,
        completed,
        completedAt: completed ? c.completedAt : null,
        worked,
        inProgress,
        due,
        overdue,
        notPassed,
        attention: rowAttention({ overdue, notPassed, due }),
        pctAtEnd: this.pctAtEnd(c, f, { completionDay, assignedDay, to, today }),
        minutesInRange,
        score,
        pathTitle: f.path_title ?? null,
      };
      return [{ ...c, range }];
    });

    /* ── Tiles: counts over the rows, so the two can never disagree ── */
    const scores = courses
      .map((c) => c.range.score?.value)
      .filter((v): v is number => typeof v === 'number');
    const tiles = {
      completed: courses.filter((c) => c.range.completed).length,
      total: courses.filter((c) => c.range.active).length,
      inProgress: courses.filter((c) => c.range.inProgress).length,
      overdue: courses.filter((c) => c.range.overdue).length,
      notPassed: courses.filter((c) => c.range.notPassed).length,
      avgScore: scores.length ? Math.round(sum(scores) / scores.length) : null,
      bestScore: scores.length ? Math.max(...scores) : null,
      certificates,
      learningMinutes: minutes,
      daysLearned: learnedDays.length,
    };

    /* ── Skills ── */
    const learningIds = courses
      .filter((c) => c.range.active && (dayOf(c.completedAt) ?? '9999-12-31') > to)
      .map((c) => Number(c.course.id));
    const courseSkills = await this.repository.skillsOfCourses(scope, learningIds);
    const titleOf = new Map(courses.map((c) => [Number(c.course.id), c.course.name as string]));
    const skills = {
      gained: gained.map((g) => ({
        name: g.name,
        courseId: g.course_id === null ? null : Number(g.course_id),
        courseTitle: g.course_title ?? null,
        earnedAt: g.earned_at,
      })),
      learning: courseSkills.map((s) => ({
        name: s.name,
        courseId: Number(s.course_id),
        courseTitle: titleOf.get(Number(s.course_id)) ?? null,
      })),
      // No role skill profile exists yet to measure a gap against.
      gaps: null,
    };

    /* ── Hours ── */
    const goalOn = orgGoal.is_set;
    const rangeMinutes = goalOn ? rangeGoalMinutes(orgGoal.monthly, days) : null;
    const activeByDay = new Map(engagement.map((e) => [String(e.day).slice(0, 10), Number(e.active_seconds) / 60]));
    const buckets = bucketsFor(from, to);

    const hours = {
      minutes,
      previous: {
        from: previous.from,
        to: previous.to,
        minutes: sum(rows.filter((r) => r.day >= previous.from && r.day <= previous.to).map((r) => r.minutes)),
      },
      allTimeMinutes: Math.round(allTimeMinutes),
      byKind: {
        lessons: sum(current.filter((r) => r.type !== 'session' && r.type !== 'external' && r.source === 'lesson').map((r) => r.minutes)),
        scorm: sum(current.filter((r) => r.type !== 'session' && r.source === 'scorm').map((r) => r.minutes)),
        sessions: sum(current.filter((r) => r.type === 'session').map((r) => r.minutes)),
        // Learning done elsewhere, self-reported (0130): "Learning done elsewhere".
        external: sum(current.filter((r) => r.source === 'external').map((r) => r.minutes)),
      },
      buckets: {
        unit: buckets.unit,
        items: buckets.items.map((b) => {
          let active = 0;
          for (const [day, m] of activeByDay) if (day >= b.start && day <= b.end) active += m;
          return {
            start: b.start,
            end: b.end,
            label: b.label,
            minutes: minutesOn(b.start, b.end),
            goalMinutes: goalOn ? rangeGoalMinutes(orgGoal.monthly, daysInclusive(b.start, b.end)) : null,
            activeMinutes: Math.round(active),
          };
        }),
      },
      goal: goalOn
        ? {
            monthlyHours: orgGoal.monthly,
            rangeMinutes,
            pct: rangeMinutes ? Math.round((minutes / rangeMinutes) * 100) : 0,
          }
        : null,
      ...this.comparisons(profiles, byUser, learnerId, me.department, view, rangeGoalMinutes(orgGoal.monthly, days)),
    };

    /* ── Weekly goal: today's value (past values are not stored) ── */
    const goalMinutes = weekly.goal_minutes ?? null;
    const weeks = weeksOverlapping(from, to);
    const weeksMet = goalMinutes
      ? weeks.filter((monday) => {
          const start = monday < from ? from : monday;
          const sunday = addDays(monday, 6);
          const end = sunday > to ? to : sunday;
          return goalMinutesOn(start, end) >= goalMinutes;
        }).length
      : 0;

    /* ── Not available ── */
    const notAvailable: Partial<Record<keyof typeof NOT_AVAILABLE, string>> = {};
    if (courses.some((c) => c.range.pctAtEnd === null)) notAvailable.pctAtEnd = NOT_AVAILABLE.pctAtEnd;
    if (to < today) notAvailable.lockHistory = NOT_AVAILABLE.lockHistory;
    notAvailable.dueDateEdits = NOT_AVAILABLE.dueDateEdits;

    return {
      range: { from, to, days, today },
      learner: { id: Number(me.id), name: me.name, organization: me.organization ?? null },
      tiles,
      courses,
      skills,
      paths: this.paths(steps, completionByCourse, from, to),
      sessions: this.sessions(sessionRows, minutesForCourse, today),
      hours,
      goals: {
        weekly: {
          goalMinutes,
          thisWeekMinutes: Number(weekly.minutes_this_week ?? 0),
          weeksMet,
          weeks: weeks.length,
        },
      },
      streak: {
        current: streak.current,
        // The same days as daysLearned (lead decision D1), so the two agree.
        longestInRange: longestRun(learnedDays, from, to),
        learnedToday: streak.learnedToday,
      },
      notAvailable,
    };
  }

  /**
   * How far through the course the learner was at the end of the range.
   * The current figure when the range ends today; otherwise rebuilt from
   * lesson completions and passes dated on or before `to` — except for a
   * course with SCORM lessons, whose part-way state is only kept for now.
   */
  private pctAtEnd(
    c: { progressPct: number; assessmentCount: number; bestScore: number | null },
    f: CourseRangeFactsRow,
    at: { completionDay: string | null; assignedDay: string; to: string; today: string },
  ): number | null {
    if (at.to >= at.today) return c.progressPct;
    if (at.completionDay !== null && at.completionDay <= at.to) return 100;
    if (at.assignedDay > at.to) return 0;
    if (f.has_scorm) return null;
    const total = Number(f.total_lessons);
    const done = Number(f.lessons_done_by_to);
    const hasAssessment = Number(c.assessmentCount) > 0 || c.bestScore !== null;
    return courseProgressPct({
      total,
      done: Math.min(done, total),
      partial: 0,
      hasAssessment,
      hasPassed: Boolean(f.passed_by_to),
    });
  }

  /** The department rank and the organization's departments, by range minutes. */
  private comparisons(
    profiles: Array<{ id: number; first_name: string | null; last_name: string | null; department: string | null }>,
    byUser: Map<number, number>,
    learnerId: number,
    department: string | null,
    view: ProgressView,
    onTrackMinutes: number,
  ) {
    const deptOf = (d: string | null) => (d && d.trim() ? d : 'Unknown');
    const minutesOf = (id: number) => Math.round(byUser.get(Number(id)) ?? 0);
    const myDept = deptOf(department);

    const members = profiles
      .filter((p) => deptOf(p.department) === myDept)
      .map((p) => ({
        name: `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim(),
        minutes: minutesOf(p.id),
        isMe: Number(p.id) === learnerId,
      }))
      .sort((a, b) => b.minutes - a.minutes || Number(b.isMe) - Number(a.isMe) || a.name.localeCompare(b.name));
    const rank = members.findIndex((m) => m.isMe) + 1;

    const departments = [...new Set(profiles.map((p) => deptOf(p.department)))].sort();
    const org = departments.map((dept) => {
      const people = profiles.filter((p) => deptOf(p.department) === dept);
      const totals = people.map((p) => minutesOf(p.id));
      return {
        dept,
        avgMinutes: totals.length ? Math.round(sum(totals) / totals.length) : 0,
        onTrack: totals.filter((m) => m >= onTrackMinutes).length,
        total: totals.length,
        isYourDept: dept === myDept,
      };
    });

    return {
      dept: {
        name: myDept,
        rank: rank > 0 ? rank : null,
        of: members.length,
        avgMinutes: members.length ? Math.round(sum(members.map((m) => m.minutes)) / members.length) : 0,
        // Other people's names and minutes: the learner's own page only.
        peers: view === 'self' ? members : null,
      },
      org,
    };
  }

  /** Learning paths assigned on or before `to`, with progress at and within the range. */
  private paths(
    steps: JourneyStepRow[],
    completionByCourse: Map<number, string | null>,
    from: string,
    to: string,
  ) {
    const byJourney = new Map<number, JourneyStepRow[]>();
    for (const step of steps) {
      const list = byJourney.get(Number(step.journey_id)) ?? [];
      list.push(step);
      byJourney.set(Number(step.journey_id), list);
    }
    const out = [];
    for (const [id, list] of byJourney) {
      const assignedAt = dayOf(list[0].assigned_at);
      if (!assignedAt || assignedAt > to) continue;
      const doneOn = list.map((s) => completionByCourse.get(Number(s.course_id)) ?? null);
      const count = list.length;
      const byTo = doneOn.filter((d) => d !== null && d <= to).length;
      const within = doneOn.filter((d) => inRange(d, from, to)).length;
      const doneNow = doneOn.filter((d) => d !== null).length;
      const next = list.find((_, i) => doneOn[i] === null);
      out.push({
        id,
        title: list[0].title,
        courseCount: count,
        completedCount: byTo,
        pctAtEnd: count ? Math.round((byTo / count) * 100) : 0,
        pctMade: count ? Math.round((within / count) * 100) : 0,
        nextStep: next?.course_name ?? null,
        assignedAt,
        status: list[0].completed_at ? 'completed' : doneNow > 0 ? 'in_progress' : 'not_started',
      });
    }
    return out;
  }

  /** Sessions on a day in the range, with their minutes in the range. */
  private sessions(
    rows: SessionInRangeRow[],
    minutesForCourse: (courseId: number | null) => number,
    today: string,
  ) {
    return rows.map((s) => {
      const lastDay = dayOf(s.end_date) ?? dayOf(s.date) ?? s.date;
      return {
        id: Number(s.id),
        name: s.title,
        date: dayOf(s.date) ?? s.date,
        type: SESSION_TYPES[s.session_type ?? ''] ?? 'virtual',
        trainer: s.trainer ?? null,
        status: sessionStatus(s.attendance_status, lastDay, today),
        minutes: minutesForCourse(s.course_id === null ? null : Number(s.course_id)),
      };
    });
  }
}
