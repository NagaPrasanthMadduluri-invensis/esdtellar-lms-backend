/**
 * PDF text (v2 docs/ai-tutor/02 §5): the text layer of each page, in reading
 * order, via pdf.js in Node.
 *
 *  - Lines are rebuilt from text items by position (top to bottom, left to
 *    right). A wide horizontal gap inside a line becomes " | ", so a table
 *    keeps its row order as pipe-separated lines.
 *  - The heading guess is the page's largest font when it is clearly larger
 *    than the body text → `section_heading`.
 *  - A page with under 40 characters of text that paints an image is a scan
 *    or a picture: counted as needing vision (phase 2), not indexed, and the
 *    source is marked 'partial'. A page with no text and no image is blank.
 *  - Pages headed like an answer key are left out (quarantine.ts).
 *  - Only the first `maxPages` pages are read; the rest makes it 'partial'.
 */
import type { Block, BlockKind, Extraction } from '../ingest.types';
import { QuarantineTracker } from '../quarantine';
import { stripInvisible } from '../text-hygiene';
import { loadPdfJs, type PdfTextItem } from './pdfjs-loader';

export const MIN_PAGE_CHARS = 40;

export interface PdfLine {
  text: string;
  size: number;
  y: number;
  table: boolean;
}

interface Positioned {
  str: string;
  x: number;
  y: number;
  w: number;
  size: number;
}

/** Text items of one page → lines in reading order. Pure; exported for tests. */
export function linesFromItems(items: PdfTextItem[]): PdfLine[] {
  const pos: Positioned[] = [];
  for (const it of items) {
    const str = it.str ?? '';
    if (!str.trim() || !it.transform) continue;
    const [a, b, c, d, e, f] = it.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b) || it.height || 10;
    pos.push({ str, x: e, y: f, w: it.width ?? 0, size });
  }
  pos.sort((p, q) => q.y - p.y || p.x - q.x);

  const rows: Positioned[][] = [];
  for (const p of pos) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row[0].y - p.y) <= Math.max(2, Math.min(row[0].size, p.size) * 0.5)) row.push(p);
    else rows.push([p]);
  }

  return rows.map((row) => {
    row.sort((p, q) => p.x - q.x);
    let text = '';
    let table = false;
    let prevEnd: number | null = null;
    let size = 0;
    for (const p of row) {
      size = Math.max(size, p.size);
      if (prevEnd !== null) {
        const gap = p.x - prevEnd;
        if (gap > p.size * 2) {
          text = text.trimEnd() + ' | ';
          table = true;
        } else if (gap > p.size * 0.15 && !/\s$/.test(text) && !/^\s/.test(p.str)) text += ' ';
      }
      text += p.str;
      prevEnd = p.x + p.w;
    }
    return { text: text.replace(/\s+/g, ' ').trim(), size: Math.round(size * 10) / 10, y: row[0].y, table };
  });
}

/** The body font size: the size carrying the most characters. */
function bodySize(lines: PdfLine[]): number {
  const weight = new Map<number, number>();
  for (const l of lines) weight.set(l.size, (weight.get(l.size) ?? 0) + l.text.length);
  let best = 0;
  let bestW = -1;
  for (const [s, w] of weight) if (w > bestW || (w === bestW && s < best)) [best, bestW] = [s, w];
  return best;
}

export interface PdfPageText {
  pageNumber: number;
  lines: PdfLine[];
  /** Has painted images (to tell a scan from a blank page). */
  hasImages: boolean;
}

/**
 * Pages → blocks. Pure (no pdf.js), so quarantine, headings and needs-vision
 * are unit-tested on plain line data.
 */
export function blocksFromPages(pages: PdfPageText[]): Extraction & { needsVision: number } {
  const blocks: Block[] = [];
  const tracker = new QuarantineTracker();
  let quarantined = 0;
  let needsVision = 0;

  for (const page of pages) {
    const chars = page.lines.reduce((n, l) => n + l.text.replace(/\s/g, '').length, 0);
    if (chars < MIN_PAGE_CHARS) {
      if (page.hasImages) needsVision++;
      // A short page may still be an answer key's title page.
      for (const l of page.lines) tracker.heading(l.text, l.size);
      continue;
    }

    const body = bodySize(page.lines);
    const max = Math.max(...page.lines.map((l) => l.size));
    const headingSize = max >= body * 1.15 ? max : null;
    const headingLines = headingSize ? page.lines.filter((l) => l.size === headingSize) : [];
    const heading = headingLines.length
      ? stripInvisible(headingLines.slice(0, 3).map((l) => l.text).join(' ')).slice(0, 120).trim()
      : null;

    let pageDropped = false;
    const kept: PdfLine[] = [];
    page.lines.forEach((l, i) => {
      const headingLike = l.size >= body * 1.15 || (i === 0 && l.text.split(/\s+/).length <= 8);
      const rank = l.size;
      if (headingLike ? tracker.heading(l.text, rank) : tracker.active) pageDropped = true;
      else if (!(headingSize && l.size === headingSize)) kept.push(l);
    });
    if (pageDropped) quarantined++;

    // Lines → paragraphs and pipe-tables.
    const locator = { page_number: page.pageNumber, section_heading: heading };
    let cur: string[] = [];
    let curKind: BlockKind = 'paragraph';
    let lastY: number | null = null;
    const flush = () => {
      const text = stripInvisible(cur.join('\n')).trim();
      if (text) blocks.push({ text, kind: curKind, heading, locator });
      cur = [];
    };
    for (const l of kept) {
      const kind: BlockKind = l.table ? 'table' : 'paragraph';
      const gap = lastY === null ? 0 : lastY - l.y;
      if (cur.length && (kind !== curKind || gap > l.size * 1.9)) flush();
      curKind = kind;
      cur.push(l.text);
      lastY = l.y;
    }
    flush();
  }
  return { blocks, quarantinedBlocks: quarantined, partialReasons: [], needsVision };
}

export class PdfUnavailableError extends Error {}

export interface PdfExtraction extends Extraction {
  needsVision: number;
  pageCount: number;
  pagesRead: number;
}

/** PDF bytes → blocks. Throws on an unreadable (damaged/encrypted) file. */
export async function extractPdf(bytes: Uint8Array, opts: { maxPages: number }): Promise<PdfExtraction> {
  const pdfjs = loadPdfJs();
  if (!pdfjs) throw new PdfUnavailableError('pdfjs-dist is not installed');
  const imageOps = new Set(
    ['paintImageXObject', 'paintInlineImageXObject', 'paintImageMaskXObject', 'paintImageXObjectRepeat', 'paintInlineImageXObjectGroup', 'paintImageMaskXObjectGroup', 'paintImageMaskXObjectRepeat', 'paintSolidColorImageMask']
      .map((k) => pdfjs.OPS[k])
      .filter((v): v is number => typeof v === 'number'),
  );
  const doc = await pdfjs.getDocument({
    // A copy: pdf.js transfers (detaches) the buffer it is given.
    data: new Uint8Array(bytes),
    verbosity: 0,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
  }).promise;
  try {
    const pageCount = doc.numPages;
    const pagesRead = Math.min(pageCount, opts.maxPages);
    const pages: PdfPageText[] = [];
    for (let n = 1; n <= pagesRead; n++) {
      const page = await doc.getPage(n);
      try {
        const { items } = await page.getTextContent();
        const lines = linesFromItems(items);
        let hasImages = false;
        const chars = lines.reduce((s, l) => s + l.text.length, 0);
        if (chars < MIN_PAGE_CHARS) {
          try {
            const ops = await page.getOperatorList();
            hasImages = ops.fnArray.some((op) => imageOps.has(op));
          } catch {
            hasImages = true; // cannot tell: assume it shows something
          }
        }
        pages.push({ pageNumber: n, lines, hasImages });
      } finally {
        page.cleanup();
      }
    }
    const out = blocksFromPages(pages);
    const partialReasons: string[] = [];
    if (pageCount > pagesRead) partialReasons.push(`Only the first ${pagesRead} of ${pageCount} pages are read.`);
    if (out.needsVision > 0) {
      partialReasons.push(
        `${out.needsVision} ${out.needsVision === 1 ? 'page looks' : 'pages look'} like a scan or a picture; the tutor can't read those yet.`,
      );
    }
    return { ...out, partialReasons, pageCount, pagesRead };
  } finally {
    await doc.destroy().catch(() => undefined);
  }
}
