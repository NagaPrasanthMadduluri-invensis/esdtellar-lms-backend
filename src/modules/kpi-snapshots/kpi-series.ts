import type { Granularity, Period } from '@/modules/reports/periods.util';

/** One stored day of the dashboard figures (`org_kpi_snapshots`). */
export interface KpiSnapshotRow {
  day: string;
  completion_rate: number;
  in_progress: number;
  overdue: number;
}

export interface KpiSeries {
  completionRate: (number | null)[];
  inProgress: (number | null)[];
  overdue: (number | null)[];
}

/** The Monday (`YYYY-MM-DD`) of the week holding a day, as weekly keys are. */
function weekStart(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

/**
 * Each period's value is the LAST stored day inside it, not a sum or an
 * average: these are levels ("17 overdue"), and a month's level is where it
 * ended, the same way the tile shows where today stands. A period with no
 * stored day is null, never 0: "no record" and "none overdue" are different
 * answers, and a zero would draw a fall that never happened.
 */
export function kpiSeries(
  periods: Period[],
  rows: KpiSnapshotRow[],
  granularity: Granularity,
): KpiSeries {
  const keyOf = (day: string) => (granularity === 'weekly' ? weekStart(day) : day.slice(0, 7));
  const latest = new Map<string, KpiSnapshotRow>();
  for (const row of rows) {
    const day = String(row.day).slice(0, 10);
    const key = keyOf(day);
    const seen = latest.get(key);
    if (!seen || String(seen.day).slice(0, 10) < day) latest.set(key, { ...row, day });
  }
  const pick = (p: Period) =>
    p.keys
      .map((k) => latest.get(k))
      .filter((r): r is KpiSnapshotRow => !!r)
      .sort((a, b) => (a.day < b.day ? 1 : -1))[0] ?? null;
  const picked = periods.map(pick);
  return {
    completionRate: picked.map((r) => (r ? Number(r.completion_rate) : null)),
    inProgress: picked.map((r) => (r ? Number(r.in_progress) : null)),
    overdue: picked.map((r) => (r ? Number(r.overdue) : null)),
  };
}
