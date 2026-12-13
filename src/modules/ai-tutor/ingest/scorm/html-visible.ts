/**
 * Visible text of UNTRUSTED package HTML (v2 docs/ai-tutor/08 step 5, 04 §6.2).
 * Pure; no DOM, nothing executed.
 *
 * Unlike lesson bodies (sanitised on write), package pages are whatever the
 * authoring tool or the course author shipped, so this builds a tolerant
 * element tree and then walks it:
 *
 *  - never read: <script>, <style>, <noscript>, <template>, <svg>, <iframe>,
 *    <object>, <canvas>, <head> (except <title>), buttons and selects, HTML
 *    comments; elements hidden with `hidden`, `aria-hidden="true"`,
 *    `display:none` or `visibility:hidden`;
 *  - quarantined (dropped whole and counted, doc 08): <form>s; the nearest
 *    container around radio / checkbox / text inputs, selects or textareas;
 *    elements with `data-correct*`; elements whose class or id says quiz,
 *    question, assessment, answer or feedback;
 *  - kept: headings (as their own block), paragraphs, list items, table rows,
 *    image alt text as "[Image: …]".
 *
 * With `{ templates: true }`, HTML templates kept in script tags
 * (`<script type="text/template">`, `text/html`, `text/x-template` …: markup
 * a page shows later, used by hand-built packages such as ADL's cmi5
 * examples) are parsed as markup, with template expressions (`<%= … %>`,
 * `{{ … }}`) removed. JavaScript is still never read.
 */
import { decodeEntities, tidy } from '../extractors/html-text';
import { stripInvisible } from '../text-hygiene';
import { isQuizMarker } from './scorm-quarantine';

interface El {
  tag: string;
  attrs: Record<string, string>;
  children: Array<El | string>;
  parent: El | null;
}

export interface VisibleBlock {
  text: string;
  kind: 'paragraph' | 'list' | 'table';
  /** h1–h6 level when the block is a heading. */
  heading?: number;
}

export interface VisibleText {
  /** The first h1/h2, else <title>. */
  title: string | null;
  blocks: VisibleBlock[];
  /** Quiz containers dropped whole. */
  quizParts: number;
  /**
   * Picture and sound files the visible page shows or plays (`<img src>`,
   * `<audio src>` / its `<source src>`), as written (relative to the page);
   * hidden elements and quiz containers are left out.
   */
  media: { images: string[]; audio: string[] };
  /**
   * `<video>` elements outside quiz containers (hidden ones too: players often
   * hide the element until play): their `src` / `<source src>` and their
   * caption / subtitle `<track src>`, as written (relative to the page).
   */
  videos: PageVideo[];
}

export interface PageVideo {
  sources: string[];
  tracks: string[];
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'template', 'iframe', 'noembed', 'noframes']);
const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'iframe', 'object', 'embed', 'canvas', 'head', 'button', 'select', 'option', 'datalist', 'audio', 'video', 'map', 'dialog']);
const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'blockquote', 'figure', 'figcaption',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'tr', 'pre', 'address', 'fieldset',
  'legend', 'caption', 'details', 'summary', 'body', 'html', 'center', 'hr', 'td', 'th',
]);
/** Containers that may be dropped as "the question" around quiz inputs. */
const QUIZ_CONTAINER = new Set(['form', 'fieldset', 'section', 'article', 'div', 'table', 'li', 'tr']);
/** Opening one of these closes an open <p>. */
const CLOSES_P = new Set(['p', 'div', 'ul', 'ol', 'table', 'section', 'article', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'form', 'fieldset', 'hr', 'header', 'footer', 'figure', 'dl']);

/** Script types that hold markup, not code. */
const TEMPLATE_TYPE = /^text\/(?:template|html|x-template|ng-template|x-handlebars-template|x-underscore-template|x-tmpl|x-jsrender)$/i;
const stripTemplateExpressions = (html: string) => html.replace(/<%[\s\S]*?%>/g, ' ').replace(/\{\{[\s\S]*?\}\}/g, ' ');

export interface VisibleOptions {
  /** Read markup templates kept in script tags (see above). */
  templates?: boolean;
}

/** A markup template of a page: its attributes and inner HTML (expressions removed). */
export interface TemplateSection {
  id: string | null;
  title: string | null;
  className: string | null;
  html: string;
}

/**
 * The markup templates of a page (`<script type="text/template" …>`), in
 * order. Pages that keep each screen in its own titled template (ADL's cmi5
 * examples) are read one template per unit.
 */
export function templateSections(html: string): TemplateSection[] {
  const out: TemplateSection[] = [];
  const re = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  for (const m of html.matchAll(re)) {
    const attrs = parseAttrs(m[1]);
    if (!TEMPLATE_TYPE.test((attrs.type ?? '').trim())) continue;
    const start = m.index + m[0].length;
    const close = html.toLowerCase().indexOf('</script', start);
    out.push({
      id: attrs.id ?? null,
      title: attrs['data-title']?.trim() || null,
      className: attrs.class ?? null,
      html: stripTemplateExpressions(html.slice(start, close < 0 ? html.length : close)),
    });
  }
  return out;
}

const ATTR = /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    if (!(name in out)) out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** Tolerant HTML → element tree. */
export function parseHtml(html: string, opts: VisibleOptions = {}): El {
  const root: El = { tag: '#root', attrs: {}, children: [], parent: null };
  let cur = root;
  const open = (tag: string) => {
    for (let e: El | null = cur; e; e = e.parent) if (e.tag === tag) return e;
    return null;
  };
  const closeTo = (target: El) => {
    cur = target.parent ?? root;
  };
  /** Implied end tags: close the nearest open `tags` unless a `stop` element comes first. */
  const closeOpen = (tags: string[], stop: string[]) => {
    for (let e: El | null = cur; e && e !== root; e = e.parent) {
      if (tags.includes(e.tag)) {
        closeTo(e);
        return;
      }
      if (stop.includes(e.tag)) return;
    }
  };
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      cur.children.push(html.slice(i));
      break;
    }
    if (lt > i) cur.children.push(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(html.slice(lt, lt + 8192));
    if (!m) {
      cur.children.push('<');
      i = lt + 1;
      continue;
    }
    i = lt + m[0].length;
    const tag = m[2].toLowerCase();
    if (m[1]) {
      const target = open(tag);
      if (target) closeTo(target);
      continue;
    }
    if (CLOSES_P.has(tag)) closeOpen(['p'], ['td', 'th', 'li', 'table', 'button']);
    if (tag === 'li') closeOpen(['li'], ['ul', 'ol', 'table']);
    if (tag === 'dt' || tag === 'dd') closeOpen(['dt', 'dd'], ['dl', 'table']);
    if (tag === 'td' || tag === 'th') closeOpen(['td', 'th'], ['tr', 'table']);
    if (tag === 'tr') closeOpen(['tr'], ['table']);
    if (tag === 'option') closeOpen(['option'], ['select', 'datalist']);
    const el: El = { tag, attrs: parseAttrs(m[3]), children: [], parent: cur };
    cur.children.push(el);
    if (VOID.has(tag) || m[3].trim().endsWith('/')) continue;
    if (tag === 'script' && opts.templates && TEMPLATE_TYPE.test((el.attrs.type ?? '').trim())) {
      // A markup template: parsed as a section of the page.
      const close = html.toLowerCase().indexOf('</script', i);
      const inner = parseHtml(stripTemplateExpressions(html.slice(i, close < 0 ? n : close)), opts);
      el.tag = 'section';
      for (const c of inner.children) if (typeof c !== 'string') c.parent = el;
      el.children = inner.children;
      const gt = close < 0 ? n : html.indexOf('>', close);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    if (RAW.has(tag)) {
      const close = html.toLowerCase().indexOf(`</${tag}`, i);
      const end = close < 0 ? n : close;
      el.children.push(html.slice(i, end));
      const gt = close < 0 ? n : html.indexOf('>', close);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    cur = el;
  }
  return root;
}

function hidden(el: El): boolean {
  const a = el.attrs;
  if ('hidden' in a) return true;
  if ((a['aria-hidden'] ?? '').toLowerCase() === 'true') return true;
  if (el.tag === 'input' && (a.type ?? '').toLowerCase() === 'hidden') return true;
  const style = (a.style ?? '').toLowerCase().replace(/\s+/g, '');
  return /display:none|visibility:hidden|opacity:0(?:\.0*)?(?:;|$)|font-size:0(?:px)?(?:;|$)/.test(style);
}

function isQuizInput(el: El): boolean {
  if (el.tag === 'select' || el.tag === 'textarea') return true;
  if (el.tag !== 'input') return false;
  const type = (el.attrs.type ?? 'text').toLowerCase();
  return ['radio', 'checkbox', 'text', ''].includes(type);
}

function quizMarked(el: El): boolean {
  if (el.tag === 'form') return true;
  if (Object.keys(el.attrs).some((k) => k.startsWith('data-correct'))) return true;
  return isQuizMarker(el.attrs.class) || isQuizMarker(el.attrs.id);
}

/**
 * Mark the containers to drop: every quiz-marked element, plus for each quiz
 * input the nearest container that is not merely a label, list item or
 * paragraph around one option.
 */
function quizContainers(root: El): Set<El> {
  const drop = new Set<El>();
  const walk = (el: El) => {
    if (quizMarked(el)) {
      drop.add(el);
      return;
    }
    if (isQuizInput(el)) {
      let c: El | null = el.parent;
      while (c && c.tag !== '#root' && !(QUIZ_CONTAINER.has(c.tag) && c.tag !== 'li' && c.tag !== 'tr')) c = c.parent;
      // Never the whole page: an input straight in <body> drops only itself.
      drop.add(c && c.tag !== '#root' && c.tag !== 'body' && c.tag !== 'html' ? c : el);
    }
    for (const ch of el.children) if (typeof ch !== 'string') walk(ch);
  };
  walk(root);
  // Only the outermost of nested drops counts.
  for (const el of [...drop]) {
    for (let p = el.parent; p; p = p.parent) {
      if (drop.has(p)) {
        drop.delete(el);
        break;
      }
    }
  }
  return drop;
}

/** Visible text of a page (or an HTML snippet from tool data). */
export function visibleText(html: string, opts: VisibleOptions = {}): VisibleText {
  const root = parseHtml(stripInvisible(html), opts);
  const drops = quizContainers(root);
  const blocks: VisibleBlock[] = [];
  let docTitle: string | null = null;
  let headingTitle: string | null = null;
  let para = '';
  const flush = () => {
    const t = tidy(para);
    if (t) blocks.push({ text: t, kind: 'paragraph' });
    para = '';
  };

  const inline = (el: El): string => {
    if (hidden(el) || SKIP.has(el.tag) || drops.has(el)) return '';
    if (el.tag === 'br') return '\n';
    if (el.tag === 'img') {
      const alt = tidy(el.attrs.alt ?? '');
      return alt ? ` [Image: ${alt}] ` : '';
    }
    return el.children.map((c) => (typeof c === 'string' ? decodeEntities(c).replace(/\s+/g, ' ') : inline(c))).join('');
  };

  const walk = (el: El) => {
    if (el.tag === 'title') {
      const t = tidy(decodeEntities(el.children.filter((c): c is string => typeof c === 'string').join(' ')));
      if (t && !docTitle) docTitle = t;
      return;
    }
    if (el.tag === 'head') {
      for (const c of el.children) if (typeof c !== 'string' && c.tag === 'title') walk(c);
      return;
    }
    if (hidden(el) || SKIP.has(el.tag) || drops.has(el)) return;
    const level = /^h([1-6])$/.exec(el.tag)?.[1];
    if (level) {
      flush();
      const t = tidy(inline(el)).replace(/\n+/g, ' ');
      if (t) {
        blocks.push({ text: t, kind: 'paragraph', heading: Number(level) });
        if (!headingTitle && Number(level) <= 2) headingTitle = t;
      }
      return;
    }
    if (el.tag === 'ul' || el.tag === 'ol') {
      flush();
      const lines: string[] = [];
      let n = 0;
      for (const c of el.children) {
        if (typeof c === 'string' || c.tag !== 'li' || hidden(c) || drops.has(c)) continue;
        const t = tidy(inline(c)).replace(/\n+/g, ' ');
        if (t) lines.push(`${el.tag === 'ol' ? `${++n}.` : '-'} ${t}`);
      }
      if (lines.length) blocks.push({ text: lines.join('\n'), kind: 'list' });
      return;
    }
    if (el.tag === 'table') {
      flush();
      const rows: string[] = [];
      const collect = (e: El) => {
        for (const c of e.children) {
          if (typeof c === 'string' || hidden(c) || drops.has(c)) continue;
          if (c.tag === 'tr') {
            const cells = c.children
              .filter((x): x is El => typeof x !== 'string' && (x.tag === 'td' || x.tag === 'th') && !hidden(x) && !drops.has(x))
              .map((x) => tidy(inline(x)).replace(/\n+/g, ' ').replace(/\|/g, '\\|'));
            if (cells.some(Boolean)) rows.push(`| ${cells.join(' | ')} |`);
          } else collect(c);
        }
      };
      collect(el);
      if (rows.length) blocks.push({ text: rows.join('\n'), kind: 'table' });
      return;
    }
    const isBlock = BLOCK.has(el.tag) || el.tag === '#root';
    if (isBlock) flush();
    for (const c of el.children) {
      if (typeof c === 'string') para += decodeEntities(c).replace(/\s+/g, ' ');
      else if (BLOCK.has(c.tag) || c.tag === 'title' || c.tag === 'head') walk(c);
      else para += inline(c);
    }
    if (isBlock) flush();
  };
  walk(root);
  flush();
  const media = { images: [] as string[], audio: [] as string[] };
  const local = (src: string | undefined) => {
    const v = (src ?? '').trim();
    return v && !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(v) ? decodeEntities(v) : null;
  };
  const collect = (el: El) => {
    if (hidden(el) || drops.has(el) || el.tag === 'head' || el.tag === 'template' || el.tag === 'script') return;
    if (el.tag === 'img') {
      const src = local(el.attrs.src);
      if (src && !media.images.includes(src)) media.images.push(src);
      return;
    }
    if (el.tag === 'audio') {
      for (const src of [el.attrs.src, ...el.children.filter((c): c is El => typeof c !== 'string' && c.tag === 'source').map((c) => c.attrs.src)]) {
        const v = local(src);
        if (v && !media.audio.includes(v)) media.audio.push(v);
      }
      return;
    }
    for (const c of el.children) if (typeof c !== 'string') collect(c);
  };
  collect(root);
  const videos: PageVideo[] = [];
  const collectVideos = (el: El) => {
    if (drops.has(el) || el.tag === 'head' || el.tag === 'template' || el.tag === 'script') return;
    if (el.tag === 'video') {
      const kids = el.children.filter((c): c is El => typeof c !== 'string');
      const sources = [el.attrs.src, ...kids.filter((c) => c.tag === 'source').map((c) => c.attrs.src)]
        .map(local).filter((v): v is string => !!v);
      const tracks = kids
        .filter((c) => c.tag === 'track' && ['', 'captions', 'subtitles'].includes((c.attrs.kind ?? '').trim().toLowerCase()))
        .map((c) => local(c.attrs.src)).filter((v): v is string => !!v);
      if (sources.length) videos.push({ sources: [...new Set(sources)], tracks: [...new Set(tracks)] });
      return;
    }
    for (const c of el.children) if (typeof c !== 'string') collectVideos(c);
  };
  collectVideos(root);
  return { title: headingTitle ?? docTitle, blocks, quizParts: drops.size, media, videos };
}

/** Plain text of an HTML snippet (tool data fields), headings and lists kept as lines. */
export function snippetText(html: string | null | undefined): string {
  if (!html) return '';
  if (!/[<&]/.test(html)) return tidy(stripInvisible(html));
  return visibleText(html).blocks.map((b) => b.text).join('\n');
}
