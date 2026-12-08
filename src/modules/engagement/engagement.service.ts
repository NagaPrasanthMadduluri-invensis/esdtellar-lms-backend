import { localDay } from '@/tz';
import { Injectable } from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';
import {
  LIMITS,
  LearningHoursService,
  type Granularity,
  type LabelledPeriod,
} from '@/modules/learning-hours/learning-hours.service';

import { EngagementRepository } from './engagement.repository';

const TRUNC_FOR: Record<Granularity, string> = {
  weekly: 'week',
  monthly: 'month',
  quarterly: 'quarter',
  yearly: 'year',
};

const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Engagement shown for a period never reads below the learning it contains.
 * Engagement is tracked from active time; learning is §10.4 completion-credited
 * (the lesson's full declared duration), so a period can credit more learning
 * than raw active time caught. But completing 45 minutes of learning means the
 * learner was present for at least that long, so engagement is floored at
 * learning — the owner's example: a 45-min lesson sits inside the hour spent in
 * the app, and the bar shows 1h engaged with 45m of it learning (2026-11-19).
 */
const engagementFloor = (trackedHours: number, learningHours: number) =>
  Math.max(trackedHours, learningHours);

function toIso(value: unknown): string {
  if (value instanceof Date) return localDay(value);
  return String(value).slice(0, 10);
}

function labelFor(iso: string, granularity: Granularity): string {
  const [y, m, d] = iso.split('-').map(Number);
  const yy = String(y).slice(2);
  if (granularity === 'weekly') return `${d} ${MONTHS[(m || 1) - 1]}`;
  if (granularity === 'monthly') return `${MONTHS[(m || 1) - 1]} '${yy}`;
  if (granularity === 'quarterly') return `Q${Math.floor(((m || 1) - 1) / 3) + 1} ${y}`;
  return `${y}`;
}

/**
 * One learner's series: the period axis is the UNION of the learning axis and
 * the periods with engaged time, as the org trend does. The learning axis alone
 * is empty for a learner with no learning hours yet, which dropped their
 * engagement entirely. The learning axis keeps its zero-filled gaps and labels;
 * an engagement-only period gets the same label format, and the union is capped
 * to the same number of most recent buckets the learning axis uses.
 */
export function learnerSeries(
  learningAxis: LabelledPeriod[],
  engagedSeconds: Map<string, number>,
  granularity: Granularity,
): TrendPoint[] {
  const learnMap = new Map(learningAxis.map((p) => [p.period, p]));
  const periods = [...new Set([...learnMap.keys(), ...engagedSeconds.keys()])]
    .sort()
    .slice(-LIMITS[granularity]);
  return periods.map((period) => {
    const p = learnMap.get(period);
    const learning = (p?.total ?? 0) / 60;
    const tracked = (engagedSeconds.get(period) ?? 0) / 3600;
    return {
      period,
      label: p?.label ?? labelFor(period, granularity),
      learningHours: round1(learning),
      engagementHours: round1(engagementFloor(tracked, learning)),
    };
  });
}

export interface TrendPoint {
  period: string;
  label: string;
  learningHours: number;
  engagementHours: number;
}

export interface EngagementTrend {
  granularity: Granularity;
  series: TrendPoint[];
  totals: { learningHours: number; engagementHours: number };
}

/**
 * Engagement (active time) tracking, and its comparison against §10.4 learning
 * hours (owner request 2026-11-19). Learning hours are REUSED from
 * `LearningHoursService` so the comparison can never disagree with the Learning
 * Hours page; engagement is this module's own metric. They measure different
 * things on purpose: engagement is time present and active in the app, learning
 * hours is time that produced course progress/completion. Engagement is drawn as
 * the superset — a learner's learning time is PART of the time they spent in the
 * app — so it is floored at learning per period (`engagementFloor`).
 */
@Injectable()
export class EngagementService {
  constructor(
    private readonly repository: EngagementRepository,
    private readonly hours: LearningHoursService,
  ) {}

  /** Record a batch of active seconds for the caller (best-effort telemetry). */
  async ping(scope: OrgScope, userId: number, seconds: number): Promise<void> {
    await this.repository.addSeconds(scope, userId, seconds);
  }

  /**
   * One learner's engagement-vs-learning trend. The learning series comes from
   * `learnerHoursTrend` (its labels and buckets) and the axis is unioned with the
   * engaged periods (`learnerSeries`), so both lines share identical periods and
   * active time shows even before any learning hours exist.
   */
  async learnerTrend(
    scope: OrgScope,
    userId: number,
    granularity: Granularity,
  ): Promise<EngagementTrend> {
    const unit = TRUNC_FOR[granularity];
    const [trend, eng] = await Promise.all([
      this.hours.learnerHoursTrend(scope, userId),
      this.repository.learnerByPeriod(scope, userId, unit),
    ]);
    const engMap = new Map(eng.map((r) => [r.period, Number(r.seconds)]));
    const series = learnerSeries(trend[granularity], engMap, granularity);
    return { granularity, series, totals: totalsOf(series) };
  }

  /** The organisation's engagement-vs-learning trend, periods unioned from both. */
  async orgTrend(
    scope: OrgScope,
    granularity: Granularity,
  ): Promise<EngagementTrend> {
    const unit = TRUNC_FOR[granularity];
    const [learningRows, engRows] = await Promise.all([
      this.hours.minutesByPeriod(scope, unit as never),
      this.repository.orgByPeriod(scope, unit),
    ]);
    const learnMap = new Map(
      learningRows.map((r: { period: unknown; minutes: unknown }) => [
        toIso(r.period),
        Number(r.minutes),
      ]),
    );
    const engMap = new Map(engRows.map((r) => [r.period, Number(r.seconds)]));
    const periods = [...new Set([...learnMap.keys(), ...engMap.keys()])].sort();
    const series: TrendPoint[] = periods.map((period) => {
      const learning = (learnMap.get(period) ?? 0) / 60;
      const tracked = (engMap.get(period) ?? 0) / 3600;
      return {
        period,
        label: labelFor(period, granularity),
        learningHours: round1(learning),
        engagementHours: round1(engagementFloor(tracked, learning)),
      };
    });
    return { granularity, series, totals: totalsOf(series) };
  }
}

function totalsOf(series: TrendPoint[]): {
  learningHours: number;
  engagementHours: number;
} {
  return {
    learningHours: round1(series.reduce((a, p) => a + p.learningHours, 0)),
    engagementHours: round1(series.reduce((a, p) => a + p.engagementHours, 0)),
  };
}
