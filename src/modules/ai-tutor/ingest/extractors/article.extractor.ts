/**
 * Rich-text articles (`lessons.body_html`, content_type 'text'; v2 docs/ai-tutor/02 §6). Pure.
 *
 * The body is already sanitised on write (`sanitizeLessonHtml`): a known, small
 * tag set with no scripts, styles, comments-that-survive or hidden attributes,
 * so a small tokenizer is enough — no DOM.
 *
 * Sections split on H1–H3. The anchor ids come from `headingAnchors()` — the
 * SAME function that adds them when the body is served — so a citation's
 * `heading_anchor_id` is always an id on the learner's page. With no H1–H3 the
 * article is cut into ~500-token runs of paragraphs (`paragraph_index`).
 *
 * Code blocks, lists and tables are kept intact as Markdown-ish text.
 */
import { headingAnchors } from '@/common/lesson-html';
import { approxTokens } from '@/common/tutor-content';

import type { Block, BlockKind, Extraction } from '../ingest.types';
import { QuarantineTracker } from '../quarantine';
import { stripInvisible } from '../text-hygiene';
import { decodeEntities, tidy } from './html-text';

/** A block before it is placed under a section. */
interface RawBlock {
  text: string;
  kind: BlockKind;
}

interface Section {
  anchorId: string | null;
  title: string | null;
  level: number;
  blocks: RawBlock[];
}

const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>|[^<]+|</g;

const PARAGRAPH_TAGS = new Set([
  'p', 'div', 'blockquote', 'figure', 'figcaption', 'caption', 'h4', 'h5', 'h6', 'section', 'article',
]);

/** Size of a heading-less run (02 §6: ~500 tokens). */
export const ARTICLE_RUN_TOKENS = 500;

/** Parse sanitised HTML into sections of blocks. Exported for tests. */
export function parseArticle(html: string): Section[] {
  const { html: anchored } = headingAnchors(html);
  const sections: Section[] = [{ anchorId: null, title: null, level: 0, blocks: [] }];
  const section = () => sections[sections.length - 1];

  let para = '';
  let heading: { level: number; id: string | null; text: string } | null = null;
  let pre: string | null = null;
  // Lists: a stack of { ordered, n }, lines collected until the outermost closes.
  const lists: { ordered: boolean; n: number }[] = [];
  let listLines: string[] = [];
  let item: string | null = null;
  // Tables
  let table: string[][] | null = null;
  let row: string[] | null = null;
  let cell: string | null = null;
  let headerRow = false;
  let tableHasHeader = false;

  const flushPara = () => {
    const t = tidy(para);
    if (t) section().blocks.push({ text: t, kind: 'paragraph' });
    para = '';
  };
  const flushItem = () => {
    if (item === null) return;
    const depth = Math.max(0, lists.length - 1);
    const top = lists[lists.length - 1];
    const bullet = top?.ordered ? `${top.n}.` : '-';
    const t = tidy(item).replace(/\n+/g, ' ');
    if (t) listLines.push(`${'  '.repeat(depth)}${bullet} ${t}`);
    item = null;
  };
  const append = (text: string) => {
    if (pre !== null) pre += text;
    else if (cell !== null) cell += text;
    else if (heading) heading.text += text;
    else if (item !== null) item += text;
    else para += text;
  };

  for (const m of anchored.matchAll(TOKEN)) {
    const [whole, closing, rawTag, attrs] = m;
    if (whole.startsWith('<!--')) continue;
    if (!rawTag) {
      // Text (or a stray '<').
      const raw = decodeEntities(whole);
      append(pre !== null ? raw : raw.replace(/\s+/g, ' '));
      continue;
    }
    const tag = rawTag.toLowerCase();
    const isClose = closing === '/';

    if (pre !== null && !(tag === 'pre' && isClose)) {
      if (tag === 'br') pre += '\n';
      continue; // tags inside <pre> (e.g. <code>) carry no text of their own
    }

    switch (tag) {
      case 'h1': case 'h2': case 'h3': {
        if (!isClose) {
          flushPara();
          const id = /\bid="([^"]+)"/.exec(attrs ?? '')?.[1] ?? null;
          heading = { level: Number(tag[1]), id, text: '' };
        } else if (heading) {
          sections.push({ anchorId: heading.id, title: tidy(heading.text) || null, level: heading.level, blocks: [] });
          heading = null;
        }
        break;
      }
      case 'pre':
        if (!isClose) {
          flushPara();
          pre = '';
        } else {
          const code = (pre ?? '').replace(/^\n+|\s+$/g, '');
          if (code.trim()) section().blocks.push({ text: '```\n' + code + '\n```', kind: 'code' });
          pre = null;
        }
        break;
      case 'code':
        append('`');
        break;
      case 'ul': case 'ol':
        if (!isClose) {
          if (lists.length === 0) {
            flushPara();
            listLines = [];
          } else flushItem();
          const start = Number(/\bstart="(\d+)"/.exec(attrs ?? '')?.[1] ?? 1);
          lists.push({ ordered: tag === 'ol', n: start - 1 });
        } else {
          flushItem();
          lists.pop();
          if (lists.length === 0 && listLines.length) {
            section().blocks.push({ text: listLines.join('\n'), kind: 'list' });
            listLines = [];
          }
        }
        break;
      case 'li':
        if (!isClose) {
          flushItem();
          const top = lists[lists.length - 1];
          if (top) top.n++;
          item = '';
        } else flushItem();
        break;
      case 'table':
        if (!isClose) {
          flushPara();
          table = [];
          tableHasHeader = false;
        } else if (table) {
          const lines = table.filter((r) => r.some((c) => c)).map((r) => `| ${r.join(' | ')} |`);
          if (tableHasHeader && lines.length > 1) {
            const cols = table[0].length;
            lines.splice(1, 0, `|${' --- |'.repeat(cols)}`);
          }
          if (lines.length) section().blocks.push({ text: lines.join('\n'), kind: 'table' });
          table = null;
        }
        break;
      case 'tr':
        if (!isClose) {
          row = [];
          headerRow = false;
        } else if (row && table) {
          if (table.length === 0 && headerRow) tableHasHeader = true;
          table.push(row);
          row = null;
        }
        break;
      case 'td': case 'th':
        if (!isClose) {
          cell = '';
          if (tag === 'th') headerRow = true;
        } else if (cell !== null) {
          row?.push(tidy(cell).replace(/\n+/g, ' ').replace(/\|/g, '\\|'));
          cell = null;
        }
        break;
      case 'br':
        append('\n');
        break;
      case 'hr':
        flushPara();
        break;
      case 'img': {
        const alt = /\balt="([^"]*)"/.exec(attrs ?? '')?.[1];
        if (alt && alt.trim()) append(` [Image: ${decodeEntities(alt).trim()}] `);
        break;
      }
      default:
        if (PARAGRAPH_TAGS.has(tag) && item === null && cell === null && !heading) flushPara();
        else if (PARAGRAPH_TAGS.has(tag) && item !== null) item += '\n';
    }
  }
  flushItem();
  if (listLines.length) section().blocks.push({ text: listLines.join('\n'), kind: 'list' });
  flushPara();
  return sections;
}

/** Group heading-less blocks into ~500-token runs, each with its first paragraph index. */
function runs(blocks: RawBlock[], startIndex: number): { index: number; blocks: RawBlock[] }[] {
  const out: { index: number; blocks: RawBlock[] }[] = [];
  let cur: RawBlock[] = [];
  let curIndex = startIndex;
  let tokens = 0;
  blocks.forEach((b, i) => {
    const t = approxTokens(b.text);
    if (cur.length && tokens + t > ARTICLE_RUN_TOKENS) {
      out.push({ index: curIndex, blocks: cur });
      cur = [];
      tokens = 0;
      curIndex = startIndex + i;
    }
    cur.push(b);
    tokens += t;
  });
  if (cur.length) out.push({ index: curIndex, blocks: cur });
  return out;
}

/** body_html → blocks with article locators, answer-key sections left out. */
export function extractArticle(html: string | null | undefined): Extraction {
  const sections = parseArticle(stripInvisible(html ?? ''));
  const blocks: Block[] = [];
  const tracker = new QuarantineTracker();
  let quarantined = 0;

  for (const s of sections) {
    const clean = s.blocks.map((b) => ({ ...b, text: stripInvisible(b.text) })).filter((b) => b.text.trim());
    if (s.level > 0) {
      // H1 outranks H2 outranks H3.
      const dropped = tracker.heading(s.title ?? '', 4 - s.level);
      if (dropped) {
        quarantined++;
        continue;
      }
    }
    if (!clean.length) continue;
    if (s.anchorId) {
      for (const b of clean) {
        blocks.push({
          text: b.text,
          kind: b.kind,
          heading: s.title,
          locator: { heading_anchor_id: s.anchorId, section_title: s.title },
        });
      }
    } else {
      // Before the first heading, or an article with none: paragraph runs.
      for (const r of runs(clean, 0)) {
        for (const b of r.blocks) {
          blocks.push({
            text: b.text,
            kind: b.kind,
            heading: null,
            locator: { heading_anchor_id: null, section_title: null, paragraph_index: r.index },
          });
        }
      }
    }
  }
  return { blocks, quarantinedBlocks: quarantined, partialReasons: [] };
}
