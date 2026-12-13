/**
 * The report blocks the assistant returns (v2 docs/ai-tutor/06 §6), built by
 * the server from tool results, never typed by the model (A7). The shapes are
 * the API contract in docs-notes/ASSISTANT-NOTES.md.
 */
import type { ToolName } from './assistant-tools';

export type AreaStatus = 'good' | 'needs_a_look' | 'fix_first';

export interface KpiItem {
  label: string;
  value: string | number;
  /** The same figure for the period before, when the report compares. */
  previous?: string | number | null;
  /** Course quality areas only: Good / Needs a look / Fix first. */
  status?: AreaStatus;
  /** One line of evidence under the value (course quality areas). */
  detail?: string;
}

/**
 * Call the existing report export route with these exact filters to download
 * the same report as .xlsx (A1). `body` is the route's own DTO.
 */
export interface ExportSpec {
  method: 'POST' | 'GET';
  path: string;
  body?: Record<string, unknown>;
}

export interface BlockSource {
  tool: ToolName;
  /** Human period label ("This year", "1 Sep 2026 – 30 Nov 2026"), null for a current snapshot. */
  period: string | null;
}

interface BlockBase {
  id: string;
  title: string;
  source: BlockSource;
  /** Small-group or scope notes that belong to this block. */
  note?: string | null;
  export?: ExportSpec | null;
}

export interface KpiBlock extends BlockBase {
  type: 'kpi';
  items: KpiItem[];
}

export interface TableBlock extends BlockBase {
  type: 'table';
  columns: string[];
  rows: (string | number | null)[][];
  /** A lesson to open per row (course quality fixes), aligned with rows; null where none. */
  row_links?: ({ lesson_id: string; course_id: string } | null)[];
}

export interface ChartBlock extends BlockBase {
  type: 'chart';
  chart: 'bar' | 'line';
  labels: string[];
  series: { name: string; data: number[] }[];
  /** '%', 'h' or '' */
  unit: string;
}

export type Block = KpiBlock | TableBlock | ChartBlock;
export type DraftBlock = Omit<KpiBlock, 'id'> | Omit<TableBlock, 'id'> | Omit<ChartBlock, 'id'>;

/** A number from a report value: "72%" → 72, "3.5h" → 3.5, "—" → null. */
export function numeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const m = /-?\d+(?:\.\d+)?/.exec(String(value ?? '').replace(/,/g, ''));
  return m ? Number(m[0]) : null;
}
