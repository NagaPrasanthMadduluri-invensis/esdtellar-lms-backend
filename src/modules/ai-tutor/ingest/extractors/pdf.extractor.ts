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
 *    or a picture. With a vision reader (TUTOR_VISION_ENABLED) it is drawn as
 *    a picture (pdf.js + @napi-rs/canvas) and read by the vision model: its
 *    text becomes the page's lines, so headings and the answer-key quarantine
 *    work on it as on any page. Unread scans make the source 'partial'. A
 *    page with no text and no image is blank.
 *  - A page WITH text whose pictures cover a quarter of it, or that draws a
 *    chart (many filled / stroked paths), also goes to the vision model; the
 *    chart's text and description are added to that page.
 *  - At most `vision.maxPages` pages per document go to the vision model.
 *  - Pages headed like an answer key are left out (quarantine.ts).
 *  - Only the first `maxPages` pages are read; the rest makes it 'partial'.
 */
import type { Block, BlockKind, Extraction } from '../ingest.types';
import { QuarantineTracker } from '../quarantine';
import { stripInvisible } from '../text-hygiene';
import { isAnswerKeyPicture, isBlankNote } from '../vision/picture-notes';
import { UNREAD_WORDS, factsOf, type MediaReader, type PictureNote, type ReadFacts, type UnreadWhy } from '../vision/vision.types';
import { loadPdfJs, type PdfDocumentProxy, type PdfJs, type PdfTextItem } from './pdfjs-loader';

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
  /** The lines came from the vision model (a scan read as a picture): kept however short. */
  fromVision?: boolean;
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
    if (chars < MIN_PAGE_CHARS && !(page.fromVision && chars > 0)) {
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

/** A page with text is sent to vision when its pictures cover this share of it… */
export const CHART_IMAGE_SHARE = 0.25;
/** …or when it paints at least this many paths (a drawn chart or diagram). */
export const CHART_PATHS = 60;
/** Pages are drawn so their long side is about this many pixels. */
const RENDER_LONG_SIDE = 1600;

export interface PdfVisionOptions {
  /** Pages sent to the vision model at most (TUTOR_MAX_VISION_ITEMS). */
  maxPages: number;
  reader: MediaReader;
  /** Told how many pages are about to be read (for the source's progress wording). */
  onPlan?: (pages: number) => void | Promise<void>;
}

const IMAGE_OPS = ['paintImageXObject', 'paintInlineImageXObject', 'paintImageMaskXObject', 'paintImageXObjectRepeat', 'paintInlineImageXObjectGroup', 'paintImageMaskXObjectGroup', 'paintImageMaskXObjectRepeat', 'paintSolidColorImageMask'];
const PAINT_OPS = ['fill', 'eoFill', 'stroke', 'fillStroke', 'eoFillStroke', 'closeStroke', 'closeFillStroke', 'closeEOFillStroke'];

/**
 * How much of a page its pictures cover and how many paths it paints, from
 * pdf.js's operator list (the transform stack is followed so a picture's
 * drawn size is known). Pure; exported for tests.
 */
export function pageShapes(
  ops: { fnArray: number[]; argsArray: unknown[] },
  OPS: Record<string, number>,
  view: number[],
): { imageShare: number; paths: number; hasImages: boolean } {
  const op = (k: string) => OPS[k];
  const imageOps = new Set(IMAGE_OPS.map(op).filter((v) => typeof v === 'number'));
  const paintOps = new Set(PAINT_OPS.map(op).filter((v) => typeof v === 'number'));
  const det = (m: unknown) => (Array.isArray(m) && m.length >= 4 ? Number(m[0]) * Number(m[3]) - Number(m[1]) * Number(m[2]) : 1);
  const stack: number[] = [];
  let scale = 1; // |determinant| of the current transform
  let area = 0;
  let paths = 0;
  let constructs = 0;
  let hasImages = false;
  ops.fnArray.forEach((fn, i) => {
    const args = ops.argsArray[i];
    if (fn === op('save')) stack.push(scale);
    else if (fn === op('restore')) scale = stack.pop() ?? 1;
    else if (fn === op('transform')) scale *= Math.abs(det(args)) || 1;
    else if (fn === op('paintFormXObjectBegin')) {
      stack.push(scale);
      scale *= Math.abs(det(Array.isArray(args) ? args[0] : null)) || 1;
    } else if (fn === op('paintFormXObjectEnd')) scale = stack.pop() ?? 1;
    else if (imageOps.has(fn)) {
      hasImages = true;
      area += scale;
    } else if (paintOps.has(fn)) paths++;
    else if (fn === op('constructPath')) constructs++;
  });
  const pageArea = Math.max(1, Math.abs((view[2] - view[0]) * (view[3] - view[1])));
  return { imageShare: Math.min(1, area / pageArea), paths: paths || constructs, hasImages };
}

/**
 * A scan's vision note → the page's lines: the verbatim text first (so its
 * first line can be a heading and an answer key is caught), then the
 * description.
 */
export function scanLines(note: PictureNote): PdfLine[] {
  const out: PdfLine[] = [];
  let y = 760;
  const push = (text: string) => {
    out.push({ text, size: 11, y, table: text.includes(' | ') });
    y -= 14;
  };
  for (const l of note.text.split('\n')) if (l.trim()) push(l.trim());
  if (note.visual) {
    y -= 30; // its own paragraph
    push(`[What the page shows] ${note.visual}`);
  }
  return out;
}

/** A chart's note → lines added below the page's own text. */
export function chartLines(note: PictureNote, below: number, size: number): PdfLine[] {
  const out: PdfLine[] = [];
  let y = below - size * 4;
  const push = (text: string, gap = 1.2) => {
    out.push({ text, size, y, table: text.includes(' | ') });
    y -= size * gap;
  };
  const what = note.kind === 'table' ? 'Table' : note.kind === 'diagram' ? 'Diagram' : note.kind === 'chart' ? 'Chart' : 'Picture';
  if (note.text) {
    push(`[${what} on this page — text]`);
    for (const l of note.text.split('\n')) if (l.trim()) push(l.trim());
    y -= size * 3;
  }
  if (note.visual) push(`[${what} on this page — what it shows] ${note.visual}`);
  return out;
}

interface PageScan {
  page: PdfPageText;
  /** Sent to vision as: a scan (no text layer) or a chart on a text page. */
  visual: 'scan' | 'chart' | null;
}

/** Draw one page as a JPEG, long side ~1600 px. Throws when drawing isn't available. */
async function renderPage(doc: PdfDocumentProxy, n: number): Promise<Buffer> {
  const factory = doc.canvasFactory;
  if (!factory) throw new Error('no canvas factory');
  const page = await doc.getPage(n);
  try {
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(3, RENDER_LONG_SIDE / Math.max(base.width, base.height, 1));
    const viewport = page.getViewport({ scale });
    const target = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
    try {
      await page.render({ canvasContext: target.context, viewport }).promise;
      return await target.canvas.encode('jpeg', 82);
    } finally {
      factory.destroy(target);
    }
  } finally {
    page.cleanup();
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** PDF bytes → blocks. Throws on an unreadable (damaged/encrypted) file. */
export async function extractPdf(
  bytes: Uint8Array,
  opts: { maxPages: number; vision?: PdfVisionOptions },
): Promise<PdfExtraction & { facts?: ReadFacts }> {
  const pdfjs: PdfJs | null = loadPdfJs();
  if (!pdfjs) throw new PdfUnavailableError('pdfjs-dist is not installed');
  const vision = opts.vision;
  const doc = await pdfjs.getDocument({
    // A copy: pdf.js transfers (detaches) the buffer it is given.
    data: new Uint8Array(bytes),
    verbosity: 0,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
  }).promise;
  const scans: PageScan[] = [];
  const rendered = new Map<number, Buffer>();
  const unread = new Map<number, UnreadWhy>();
  let pageCount = 0;
  let pagesRead = 0;
  try {
    pageCount = doc.numPages;
    pagesRead = Math.min(pageCount, opts.maxPages);
    for (let n = 1; n <= pagesRead; n++) {
      const page = await doc.getPage(n);
      try {
        const { items } = await page.getTextContent();
        const lines = linesFromItems(items);
        const chars = lines.reduce((s, l) => s + l.text.length, 0);
        let hasImages = false;
        let visual: PageScan['visual'] = null;
        // Charts are only looked for when pictures can be read (the operator list costs time).
        if (chars < MIN_PAGE_CHARS || vision?.reader.picturesOn) {
          try {
            const shapes = pageShapes(await page.getOperatorList(), pdfjs.OPS, page.view);
            hasImages = shapes.hasImages;
            if (chars < MIN_PAGE_CHARS) visual = hasImages ? 'scan' : null;
            else if (shapes.imageShare >= CHART_IMAGE_SHARE || shapes.paths >= CHART_PATHS) visual = 'chart';
          } catch {
            hasImages = chars < MIN_PAGE_CHARS; // cannot tell: assume a short page shows something
            if (hasImages) visual = 'scan';
          }
        }
        scans.push({ page: { pageNumber: n, lines, hasImages }, visual });
      } finally {
        page.cleanup();
      }
    }

    // Draw the pages the vision model will read (scans first: they have no text at all).
    if (vision) {
      const wanted = scans.filter((p) => p.visual).sort((a, b) => (a.visual === b.visual ? 0 : a.visual === 'scan' ? -1 : 1));
      if (!vision.reader.picturesOn) {
        for (const p of wanted) unread.set(p.page.pageNumber, 'off');
      } else {
        const send = wanted.slice(0, vision.maxPages);
        for (const p of wanted.slice(vision.maxPages)) unread.set(p.page.pageNumber, 'limit');
        await vision.onPlan?.(send.length);
        let drawing = true;
        for (const p of send) {
          if (!drawing) {
            unread.set(p.page.pageNumber, 'not_set_up');
            continue;
          }
          try {
            rendered.set(p.page.pageNumber, await renderPage(doc, p.page.pageNumber));
          } catch {
            // No canvas (the optional @napi-rs/canvas is missing) or a page pdf.js can't draw.
            drawing = rendered.size > 0;
            unread.set(p.page.pageNumber, drawing ? 'format' : 'not_set_up');
          }
        }
      }
    }
  } finally {
    await doc.destroy().catch(() => undefined);
  }

  // Read the drawn pages, then put their text where it belongs.
  let leftOutCharts = 0;
  let readByVision = 0;
  if (vision && rendered.size) {
    const outcomes = await vision.reader.pictures([...rendered].map(([n, jpeg]) => ({ id: String(n), bytes: jpeg })));
    for (const s of scans) {
      const o = outcomes.get(String(s.page.pageNumber));
      if (!o) continue;
      if (!o.ok) {
        unread.set(s.page.pageNumber, o.why);
        continue;
      }
      if (isBlankNote(o.note)) continue;
      readByVision++;
      if (s.visual === 'scan') {
        s.page.lines = scanLines(o.note);
        s.page.fromVision = true;
      } else if (isAnswerKeyPicture(o.note)) {
        leftOutCharts++;
      } else {
        const last = s.page.lines.reduce((m, l) => Math.min(m, l.y), Infinity);
        const size = bodySize(s.page.lines) || 11;
        s.page.lines = [...s.page.lines, ...chartLines(o.note, Number.isFinite(last) ? last : 760, size)];
      }
    }
  }

  const out = blocksFromPages(scans.map((s) => s.page));
  const partialReasons: string[] = [];
  const notes: string[] = [];
  if (pageCount > pagesRead) partialReasons.push(`Only the first ${pagesRead} of ${pageCount} pages are read.`);
  const scanPages = new Set(scans.filter((s) => s.visual === 'scan').map((s) => s.page.pageNumber));
  const unreadScans = [...unread.entries()].filter(([n]) => scanPages.has(n));
  const unreadCharts = [...unread.entries()].filter(([n]) => !scanPages.has(n));
  if (!vision) {
    if (out.needsVision > 0) {
      partialReasons.push(`${out.needsVision} ${out.needsVision === 1 ? 'page looks' : 'pages look'} like a scan or a picture; the tutor can't read those yet.`);
    }
  } else {
    if (readByVision) notes.push(`${plural(readByVision, 'page was', 'pages were')} read from ${readByVision === 1 ? 'its picture' : 'their pictures'} by the AI picture reader (scans, charts or tables).`);
    if (unreadScans.length) {
      const why = factsOf(0, 0, unreadScans.map(([, w]) => w)).unreadWhy!;
      partialReasons.push(`${plural(unreadScans.length, 'page looks', 'pages look')} like a scan or a picture and ${unreadScans.length === 1 ? "wasn't" : "weren't"} read: ${UNREAD_WORDS[why]}.`);
    }
    if (unreadCharts.length) {
      const why = factsOf(0, 0, unreadCharts.map(([, w]) => w)).unreadWhy!;
      notes.push(`${plural(unreadCharts.length, 'chart or table', 'charts or tables')} on text pages ${unreadCharts.length === 1 ? "wasn't" : "weren't"} described: ${UNREAD_WORDS[why]}.`);
    }
  }
  const facts = vision ? factsOf(readByVision, 0, [...unread.values()]) : undefined;
  return {
    ...out,
    quarantinedBlocks: out.quarantinedBlocks + leftOutCharts,
    partialReasons,
    notes,
    pageCount,
    pagesRead,
    ...(facts ? { facts } : {}),
  };
}
