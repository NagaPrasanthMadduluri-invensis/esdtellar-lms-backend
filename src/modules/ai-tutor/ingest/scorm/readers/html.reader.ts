/**
 * The generic reader (v2 docs/ai-tutor/08 step 5): visible text of each HTML
 * file the manifest lists for a SCO — its launch page first, then the other
 * pages in manifest order. One page = one unit ("Page 4: Scoring"), numbered
 * in that order (quiz pages keep their numbers). Used for hand-built packages,
 * and as the fallback for tools without a reader yet (Captivate) or whose data
 * could not be parsed.
 *
 * Pages named question*, quiz*, assessment*, test*, exam*, answer* are not
 * read and count as quiz parts; scripts are never read (a `questions.js` is
 * not even opened). Inside a page, forms and quiz markup are dropped
 * (html-visible.ts). The LMS wrapper's own pages (`scormdriver/`, a
 * "goodbye" or blank page) are not course pages and are skipped.
 *
 * Also, from published packages:
 *  - markup kept in `<script type="text/template">` is read (never JS); a page
 *    holding several titled templates (ADL's cmi5 examples: one per screen,
 *    `data-title="Geological Time"`) gives one unit per template;
 *  - Lectora keeps each text box as an HTML string handed to
 *    `textN.addInnerText('…')` in the page's script; that string literal is
 *    cut out by the literal scanner (never run) and read as markup. A Lectora
 *    question is an inline object `new ObjInline('qu14758', …)` with its
 *    choices in `combo…` / `radio…` / `check…` objects and its feedback in
 *    `trivAlert(…)`: a page holding one is dropped whole, one count per
 *    question (seen in a published Lectora course; other question types and
 *    Lectora's test/survey objects are matched by name, unverified);
 *  - a lone SCO / launch activity whose manifest lists no files (Tin Can,
 *    cmi5, an entry point only) also reads the package's other HTML pages,
 *    in path order (the Tin Can golf example keeps its pages in folders).
 */
import { templateSections, visibleText, type VisibleBlock } from '../html-visible';
import { findCalls } from '../js-literal';
import { dirOf } from '../package-files';
import { isQuizFileName, isQuizMarker, isQuizOnlyTitle } from '../scorm-quarantine';
import type { ReaderContext, ReaderOutput, ScormUnit } from '../scorm.types';
import { pageMedia, unitMedia } from '../unit-media';
import { pageVideos } from '../unit-video';

const PAGE = /\.(?:html?|xhtml)$/i;
/** The LMS wrapper's pages, not the course's. */
const WRAPPER_PAGE = /(?:^|\/)(?:scormdriver|lms)\/|(?:^|\/)(?:goodbye|blank|aicccomm|indexapi)\.html?$/i;
/** At most this many extra pages are read for a SCO without a file list. */
const MAX_SIBLING_PAGES = 400;
/**
 * Lectora question / test objects: `ObjInline('qu…')` questions with
 * `combo…` / `radio…` / `check…` / `entry…` answer objects (seen), and
 * question / test / survey object classes and scripts (names unverified: when
 * in doubt, drop the page).
 */
const LECTORA_QUIZ = /\bObjInline\s*\(\s*['"](?:qu|combo|radio|check|entry|drag|drop|hotspot|match|rank)\d+['"]|\bnew\s+Obj(?:Question|Test|Survey|Quiz|Radio|CheckBox|Entry|DragDrop|HotSpot)\w*\s*\(|trivantis-(?:test|quest|survey)\w*\.js/i;
const LECTORA_QUESTION_ID = /\bObjInline\s*\(\s*['"](qu\d+)['"]/g;

export const isWrapperPage = (path: string) => WRAPPER_PAGE.test(path);

/** A loading placeholder, not course text: the whole visible text is one of these. */
const LOADER_WORDS = /^(?:(?:loading|please\s+wait|one\s+moment|just\s+a\s+moment|initiali[sz]ing|starting|preparing|launching)(?:\s+(?:the\s+|your\s+)?(?:course|content|module|lesson|page|player|data|training))?(?:[\s,]*(?:please\s+wait|one\s+moment))?\s*(?:\.{1,3}|…|!)?|(?:please\s+)?enable\s+javascript\b.*|javascript\s+(?:is\s+)?(?:required|disabled|must\s+be\s+enabled)\b.*|this\s+(?:course|page|content)\s+(?:requires|needs)\s+javascript\b.*|you\s+need\s+to\s+enable\s+javascript\b.*)$/i;
/** Fewer word characters than this, while the page runs its own scripts, is a shell the scripts fill. */
export const LOADER_MAX_WORD_CHARS = 60;
/** Vendor and LMS-wrapper scripts: loading them does not make a page a script-drawn course. */
const WRAPPER_SCRIPT = /(?:^|\/)(?:jquery|scormdriver|scorm_?api|apiwrapper|pipwerks|lms|scorm(?:12|2004)?)[^/]*\.js$|(?:^|\/)(?:scormdriver|lms|scorm|scorm_?api|wrapper)\//i;

/** True when the page runs its own scripts: a local, non-wrapper `<script src>` or an inline script of some size. */
export function runsOwnScripts(html: string): boolean {
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = m[1];
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase() ?? '';
    if (type && !/javascript|module|ecmascript/.test(type)) continue; // templates, JSON-LD
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (src) {
      if (!/^[a-z][a-z0-9+.-]*:|^\/\//i.test(src.trim()) && !WRAPPER_SCRIPT.test(src.replace(/[?#].*$/, ''))) return true;
    } else if (m[2].trim().length >= 200) return true;
  }
  return false;
}

/**
 * A page that only shows a loading placeholder ("Loading course…", "Please
 * wait", "Enable JavaScript") or under ~60 characters of words while it runs
 * its own scripts: the course is drawn by those scripts, so its own text is
 * not the course and must never make the package "ready" on its own.
 */
export function isLoaderPage(html: string, blocks: VisibleBlock[]): 'placeholder' | 'short' | null {
  const text = blocks.map((b) => b.text).join(' ').replace(/\s+/g, ' ').trim();
  const words = (text.match(/\p{L}{2,}/gu) ?? []).join(' ');
  if (text && text.length <= 200 && LOADER_WORDS.test(text.replace(/^[^\p{L}]+/u, '').replace(/[^\p{L}.!…]+$/u, ''))) return 'placeholder';
  return words.length < LOADER_MAX_WORD_CHARS && runsOwnScripts(html) ? 'short' : null;
}

/** The SCO's pages in order: launch file, then listed HTML files. */
export function scoPages(sco: ReaderContext['sco']): string[] {
  const pages = [sco.href, ...sco.files].filter((p): p is string => !!p && !sco.remote && PAGE.test(p));
  return [...new Set(pages)];
}

/** Lectora's text boxes: the markup strings given to `addInnerText(…)`, or null for another page. */
function lectoraText(html: string): VisibleBlock[] | null {
  if (!/\baddInnerText\s*\(/.test(html) || !/trivantis/i.test(html)) return null;
  const blocks: VisibleBlock[] = [];
  for (const args of findCalls(html, 'addInnerText')) {
    const markup = args.find((a): a is string => typeof a === 'string');
    // The visual copy is aria-hidden for screen readers; it is the text a learner sees.
    if (markup) blocks.push(...visibleText(markup.replace(/\saria-hidden\s*=\s*(["'])true\1/gi, '')).blocks);
  }
  return blocks;
}

/**
 * Lectora's pictures and sounds: file names given as string literals to its
 * page objects (`new ObjImage('image12', …, 'images/chart.png', …)`, audio
 * objects). Only quoted relative file names are taken; nothing is run.
 */
function lectoraMedia(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/(['"])([^'"\s<>]{1,200}\.(?:png|jpe?g|gif|webp|mp3|m4a|wav|ogg))\1/gi)) {
    const ref = m[2];
    if (!/^[a-z][a-z0-9+.-]*:|^\/\//i.test(ref) && !out.includes(ref)) out.push(ref);
  }
  return out;
}

export async function readHtml(ctx: ReaderContext): Promise<ReaderOutput> {
  const { files, sco, tally } = ctx;
  const units: ScormUnit[] = [];
  let missing = 0;
  let missingVideos = 0;
  let pages = scoPages(sco);
  if (ctx.siblingPages && sco.href && !sco.files.length) {
    const root = dirOf(sco.href);
    const more = files.files
      .filter((f) => PAGE.test(f) && (!root || f.startsWith(`${root}/`)) && !isWrapperPage(f))
      .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
      .slice(0, MAX_SIBLING_PAGES);
    pages = [...new Set([...pages, ...more])];
  }
  let n = 0;
  for (const page of pages) {
    if (isWrapperPage(page) && page !== sco.href) continue;
    n++;
    if (isQuizFileName(page)) {
      tally.quizFile(page);
      continue;
    }
    if (!files.has(page)) {
      missing++;
      continue;
    }
    const html = await files.text(page);
    if (html === null) continue; // too large / over the package limit: reported by the extractor
    if (LECTORA_QUIZ.test(html)) {
      tally.quizFile(page, new Set([...html.matchAll(LECTORA_QUESTION_ID)].map((m) => m[1])).size);
      continue;
    }
    const sections = templateSections(html).filter((t) => t.title);
    if (sections.length >= 2) {
      // One unit per titled template; the page's own text (shell, prompts) is not a screen.
      n--;
      for (const t of sections) {
        n++;
        if (isQuizOnlyTitle(t.title) || isQuizMarker(t.id) || isQuizMarker(t.className)) {
          tally.parts++;
          continue;
        }
        const v = visibleText(t.html);
        tally.parts += v.quizParts;
        units.push({ scoId: sco.scoId, scoTitle: sco.title, kind: 'page', index: n, title: t.title, blocks: v.blocks, source: page });
      }
      continue;
    }
    const lectora = lectoraText(html);
    const v = visibleText(html, { templates: true });
    tally.parts += v.quizParts;
    const media = lectora ? unitMedia(files, lectoraMedia(html), [dirOf(page), '']) : pageMedia(files, page, v.media);
    const vids = await pageVideos(files, page, html, v.videos);
    missingVideos += vids.missing;
    const loader = lectora ? null : isLoaderPage(html, v.blocks);
    units.push({
      scoId: sco.scoId, scoTitle: sco.title, kind: 'page', index: n, title: v.title, blocks: lectora ?? v.blocks, media, source: page,
      ...(loader ? { loader } : {}),
      ...(vids.videos.length ? { videos: vids.videos } : {}),
    });
  }
  const partialReasons = missing
    ? [`${missing} ${missing === 1 ? 'page' : 'pages'} the package lists ${missing === 1 ? 'is' : 'are'} missing from it.`]
    : [];
  if (missingVideos) {
    partialReasons.push(`${missingVideos} ${missingVideos === 1 ? 'video' : 'videos'} the package's pages show ${missingVideos === 1 ? 'is' : 'are'} missing from it.`);
  }
  return { found: units.length > 0, units, partialReasons };
}
