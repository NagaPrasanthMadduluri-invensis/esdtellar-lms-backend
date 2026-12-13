/**
 * The script-data reader (reader s5): courses whose pages are drawn by their
 * own scripts from data (`window.COURSE = {…}` in `content/course.js`,
 * `const BRANCHES = {…}` inline in a one-file package). Nothing is run: the
 * scripts are read as text and their object / array literals cut out by the
 * strict literal scanner (js-literal.ts), then walked by script-data.ts.
 *
 * Which scripts: every inline script of the pages the HTML reader read, the
 * local scripts they load (`<script src>`), and local `.js` files their
 * inline scripts name (dynamic loaders). Never: vendor / player / LMS-wrapper
 * libraries, `engine/` / `lib/` / `vendor/` folders, minified files, source
 * maps, `docs/`, design documents or READMEs.
 *
 * Also inside the package:
 *  - video scripts (`VIDEOS.welcome.scenes[].say`) — on the screen that plays
 *    them (`video: "welcome"`) or as a unit of their own; timed from a caption
 *    file named like the video (`captions/welcome.vtt`) when there is one;
 *  - other caption files, read as videos of their own;
 *  - PDF guides in a resources / downloads folder (or named by the course's
 *    `resources[]`), read with the PDF extractor, one unit per guide with the
 *    page in the locator.
 */
import { extractPdf, PdfUnavailableError } from '../../extractors/pdf.extractor';
import { extractCaptions, parseVtt, type Cue } from '../../extractors/captions.extractor';
import { toWebVtt } from '@/modules/media/captions.util';
import type { VisibleBlock } from '../html-visible';
import { dataAssignments, type DataAssignment } from '../js-literal';
import { dirOf, type PackageFiles } from '../package-files';
import { resolveMedia } from '../unit-media';
import { humanize, readScriptValues, type ScriptData, type ScriptVideo } from '../script-data';
import type { ManifestSco } from '../manifest';
import type { QuizTally } from '../scorm-quarantine';
import type { ScormUnit } from '../scorm.types';

/** Scripts never opened for data: libraries, players, wrappers, engines, maps. */
const LIBRARY_SCRIPT = /(?:^|\/)(?:jquery|bootstrap|react|vue|angular|preact|lodash|underscore|gsap|tweenmax|anime|three|lottie|howler|hls|dash|video(?:js)?|plyr|mediaelement|jwplayer|pdf|scormdriver|scorm_?api|apiwrapper|pipwerks|lms|polyfills?|require|modernizr|d3|chart|swiper|popper|axios|moment|marked|highlight)(?:[-.](?:\d[\w.-]*|min|slim|bundle|core|esm|umd|js|all))*\.js$|\.min\.js$/i;
const EXCLUDED_PATH = /(?:^|\/)(?:docs?|documentation|design|designs|engine|engines|lib|libs|vendor|vendors|node_modules|third[_-]?party|scormdriver|lms|build|dist|src-maps?)\//i;
const EXCLUDED_NAME = /(?:^|\/)(?:readme|changelog|license|course[-_ ]?design[-_ ]?document)[^/]*$|\.(?:map|md|markdown|txt)$/i;
const GUIDE_FOLDER = /(?:^|\/)(?:resources?|downloads?|handouts?|guides?|materials?|attachments?)\//i;
const CAPTION_EXT = /\.(?:vtt|srt)$/i;

const MAX_SCRIPTS = 40;
const MAX_GUIDES = 10;
const GUIDE_MAX_BYTES = 30 * 1024 * 1024;
const GUIDE_MAX_PAGES = 100;
const MAX_CAPTION_FILES = 30;
/** A video-script window, as for captions. */
const WINDOW_SECONDS = 45;

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:|^\/\//i.test(s);
export const isExcludedFile = (path: string) => EXCLUDED_PATH.test(path) || EXCLUDED_NAME.test(path);

/** A page's inline scripts (JavaScript only: templates and JSON-LD are not code) and its `<script src>`s. */
export function pageScripts(html: string): { inline: string[]; srcs: string[] } {
  const inline: string[] = [];
  const srcs: string[] = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = m[1];
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase() ?? '';
    if (type && !/javascript|module|ecmascript/.test(type)) continue;
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.trim();
    if (src) {
      if (!isUrl(src)) srcs.push(src.replace(/[?#].*$/, ''));
    } else if (m[2].trim()) inline.push(m[2]);
  }
  return { inline, srcs };
}

/** Local `.js` names quoted in inline code (`load('content/course.js')`). */
function quotedScripts(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/(["'`])([^"'`\s<>()]{1,200}\.js)\1/g)) if (!isUrl(m[2]) && !out.includes(m[2])) out.push(m[2]);
  return out;
}

export interface ScriptDataPage {
  path: string;
  sco: ManifestSco;
}

export interface ScriptDataOutput {
  /** Course data, video scripts or loose text were found. */
  found: boolean;
  /** Module, screen, video and guide units, in course order. */
  units: ScormUnit[];
  /** Loose data text (inline `BRANCHES` …) per page path. */
  pageBlocks: Map<string, VisibleBlock[]>;
  partialReasons: string[];
  counts: { modules: number; screens: number; videoScripts: number; captionFiles: number; guides: number };
}

/** Scene → caption alignment: the scene starts at the first cue holding its first words. */
const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);

export function sceneTimes(video: ScriptVideo, cues: Cue[]): Array<{ start: number; end: number } | null> {
  const starts: Array<number | null> = [];
  let from = 0;
  for (const scene of video.scenes) {
    const first = words(scene.say[0] ?? '').slice(0, 5).join(' ');
    let found: number | null = null;
    if (first) {
      for (let i = from; i < cues.length; i++) {
        const cw = words(cues[i].text).join(' ');
        const head = first.split(' ').slice(0, Math.min(4, first.split(' ').length)).join(' ');
        if (cw.includes(head) || (cw.length >= 12 && first.startsWith(cw.slice(0, 40)))) {
          found = i;
          break;
        }
      }
    }
    starts.push(found === null ? null : cues[found].start);
    if (found !== null) from = found + 1;
  }
  const end = cues.length ? cues[cues.length - 1].end : 0;
  return starts.map((s, i) => {
    if (s === null) return null;
    const next = starts.slice(i + 1).find((x): x is number => x !== null);
    return { start: s, end: next ?? end };
  });
}

/** A video script's scenes → timed windows (≥ 45 s) when its captions line up, else null. */
function timedParts(video: ScriptVideo, cues: Cue[]): ScormUnit['parts'] | null {
  const times = sceneTimes(video, cues);
  if (!times[0] || times.filter(Boolean).length < Math.ceil(video.scenes.length / 2)) return null;
  const parts: NonNullable<ScormUnit['parts']> = [];
  let cur: { blocks: VisibleBlock[]; start: number; end: number } | null = null;
  video.scenes.forEach((scene, i) => {
    const t = times[i];
    if (cur && t && cur.end - cur.start >= WINDOW_SECONDS) {
      parts.push({ blocks: cur.blocks, at: { media_start_seconds: Math.floor(cur.start), media_end_seconds: Math.ceil(cur.end) } });
      cur = null;
    }
    if (!cur) cur = { blocks: [], start: t?.start ?? 0, end: t?.end ?? 0 };
    cur.blocks.push(...scene.blocks);
    if (t) cur.end = Math.max(cur.end, t.end);
  });
  if (cur) {
    const c = cur as { blocks: VisibleBlock[]; start: number; end: number };
    parts.push({ blocks: c.blocks, at: { media_start_seconds: Math.floor(c.start), media_end_seconds: Math.ceil(c.end) } });
  }
  return parts;
}

const captionId = (path: string) => (path.split('/').pop() ?? path).replace(CAPTION_EXT, '').replace(/[._-](?:[a-z]{2,3}(?:[-_][a-z]{2,4})?)$/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');

export async function readScriptData(files: PackageFiles, pages: ScriptDataPage[], tally: QuizTally): Promise<ScriptDataOutput> {
  const out: ScriptDataOutput = {
    found: false, units: [], pageBlocks: new Map(), partialReasons: [],
    counts: { modules: 0, screens: 0, videoScripts: 0, captionFiles: 0, guides: 0 },
  };
  if (!pages.length) return out;

  // 1. Scripts, in load order: each page's inline code and the local scripts it loads.
  const perPage = new Map<string, DataAssignment[]>();
  const fromFiles: DataAssignment[] = [];
  const opened = new Set<string>();
  let scripts = 0;
  for (const { path } of pages) {
    const html = await files.text(path);
    if (!html) continue;
    const { inline, srcs } = pageScripts(html);
    const local: DataAssignment[] = [];
    for (const code of inline) local.push(...dataAssignments(code));
    perPage.set(path, local);
    const refs = [...srcs, ...inline.flatMap(quotedScripts)];
    for (const ref of refs) {
      if (scripts >= MAX_SCRIPTS) break;
      const p = resolveMedia(files, ref, [dirOf(path), '']);
      if (!p || opened.has(p) || !/\.m?js$/i.test(p) || LIBRARY_SCRIPT.test(p) || isExcludedFile(p)) continue;
      opened.add(p);
      scripts++;
      const text = await files.text(p, 'data');
      if (text) fromFiles.push(...dataAssignments(text));
    }
  }

  // 2. Walk the data: loaded files first (the course), then each page's inline data.
  const data: ScriptData = readScriptValues(fromFiles, tally);
  for (const { path } of pages) {
    const inline = readScriptValues(perPage.get(path) ?? [], tally);
    data.courses.push(...inline.courses);
    data.videos.push(...inline.videos.filter((v) => !data.videos.some((w) => w.id === v.id)));
    const blocks = inline.loose.flatMap((l) => l.blocks);
    if (blocks.length) out.pageBlocks.set(path, blocks);
  }
  for (const l of data.loose) {
    // Loose data in a loaded file belongs to the first page.
    const first = pages[0].path;
    out.pageBlocks.set(first, [...l.blocks, ...(out.pageBlocks.get(first) ?? [])]);
  }

  // 3. Units: modules and screens, in course order.
  const sco = pages[0].sco;
  const base = { scoId: sco.scoId, scoTitle: sco.title };
  const linked = new Map<string, ScormUnit>();
  for (const course of data.courses) {
    let overviewDone = false;
    for (const m of course.modules) {
      if (m.real) {
        const blocks = [...(overviewDone ? [] : course.overview), ...m.blocks];
        overviewDone = true;
        if (blocks.length) {
          out.units.push({ ...base, kind: 'module', index: m.index, title: m.title, toolRef: m.ref, blocks });
          out.counts.modules++;
        }
      }
      for (const s of m.screens) {
        const unit: ScormUnit = { ...base, kind: 'screen', index: s.index, title: s.title, toolRef: s.ref, blocks: s.blocks };
        for (const r of s.videoRefs) if (!linked.has(r.toLowerCase())) linked.set(r.toLowerCase(), unit);
        if (s.blocks.length || s.videoRefs.length) out.units.push(unit);
      }
    }
    if (!overviewDone && course.overview.length) {
      const first = pages[0].path;
      out.pageBlocks.set(first, [...course.overview, ...(out.pageBlocks.get(first) ?? [])]);
    }
  }

  // 4. Video scripts: on the screen that plays them, else a unit of their own; timed by a matching caption file.
  const captionFiles = files.files.filter((f) => CAPTION_EXT.test(f) && !isExcludedFile(f)).slice(0, MAX_CAPTION_FILES);
  const usedCaptions = new Set<string>();
  let videoNo = 0;
  for (const v of data.videos) {
    const id = v.id.toLowerCase().replace(/[^a-z0-9]/g, '');
    const cap = captionFiles.find((f) => captionId(f) === id);
    let parts: ScormUnit['parts'] | null = null;
    if (cap) {
      usedCaptions.add(cap);
      const text = await files.text(cap);
      try {
        parts = text ? timedParts(v, parseVtt(toWebVtt(text))) : null;
      } catch {
        parts = null;
      }
    }
    const title = `Video: ${v.title ?? humanize(v.id)}`;
    const head: VisibleBlock = { text: title, kind: 'paragraph' };
    const all = v.scenes.flatMap((s) => s.blocks);
    const screen = linked.get(v.id.toLowerCase());
    if (screen) {
      if (parts) {
        parts[0].blocks.unshift(head);
        screen.parts = [...(screen.parts ?? []), ...parts];
      } else screen.blocks = [...screen.blocks, head, ...all];
    } else {
      out.units.push({ ...base, kind: 'video', index: ++videoNo, title: v.title ?? humanize(v.id), toolRef: v.id, blocks: parts ? [] : all, ...(parts ? { parts } : {}) });
    }
    out.counts.videoScripts++;
  }
  // Screens that name a video with no script and no text are not units.
  out.units = out.units.filter((u) => u.blocks.length || u.parts?.length);

  // 5. Caption files not used above: videos of their own (only when there is course data to sit beside).
  const hasData = out.units.length > 0 || out.pageBlocks.size > 0;
  if (hasData) {
    for (const cap of captionFiles) {
      if (usedCaptions.has(cap)) continue;
      const text = await files.text(cap);
      if (!text) continue;
      let blocks: Array<{ text: string; locator: Record<string, unknown> }> = [];
      try {
        blocks = extractCaptions(toWebVtt(text)).blocks;
      } catch {
        blocks = [];
      }
      if (!blocks.length) continue;
      out.units.push({
        ...base, kind: 'video', index: ++videoNo, title: humanize(cap.split('/').pop() ?? cap), toolRef: cap, blocks: [],
        parts: blocks.map((b) => ({
          blocks: [{ text: b.text, kind: 'paragraph' as const }],
          at: { media_start_seconds: Math.floor(Number(b.locator.start_seconds ?? 0)), media_end_seconds: Math.ceil(Number(b.locator.end_seconds ?? 0)) },
        })),
      });
      out.counts.captionFiles++;
    }
  }

  // 6. Guides: PDFs in a resources / downloads folder, or named by the course's resources list.
  if (hasData) {
    const resources = data.courses.flatMap((c) => c.resources);
    const named = new Map<string, { title: string | null; desc: string | null }>();
    for (const r of resources) {
      const p = resolveMedia(files, r.file, ['', ...pages.map((x) => dirOf(x.path))]);
      if (p && /\.pdf$/i.test(p)) named.set(p, { title: r.title, desc: r.desc });
    }
    const pdfs = [...new Set([...named.keys(), ...files.files.filter((f) => /\.pdf$/i.test(f) && GUIDE_FOLDER.test(f))])]
      .filter((p) => !isExcludedFile(p));
    let guideNo = 0;
    let unreadGuides = 0;
    for (const p of pdfs.slice(0, MAX_GUIDES)) {
      const meta = named.get(p);
      const title = meta?.title ?? humanize(p.split('/').pop() ?? p);
      const bytes = await files.binary(p, GUIDE_MAX_BYTES);
      if (!bytes || bytes === 'too_large') {
        unreadGuides++;
        continue;
      }
      try {
        const x = await extractPdf(new Uint8Array(bytes), { maxPages: GUIDE_MAX_PAGES });
        const byPage = new Map<number, VisibleBlock[]>();
        for (const b of x.blocks) {
          const n = Number(b.locator.page_number ?? 1);
          byPage.set(n, [...(byPage.get(n) ?? []), { text: b.text, kind: b.kind === 'table' ? 'table' : 'paragraph' }]);
        }
        if (!byPage.size) {
          unreadGuides++;
          continue;
        }
        out.units.push({
          ...base, kind: 'guide', index: ++guideNo, title, toolRef: p,
          blocks: meta?.desc ? [{ text: meta.desc, kind: 'paragraph' }] : [],
          parts: [...byPage].map(([n, blocks]) => ({ blocks, at: { page_number: n } })),
        });
        out.counts.guides++;
        if (x.quarantinedBlocks) tally.parts += x.quarantinedBlocks;
      } catch (e) {
        unreadGuides++;
        if (!(e instanceof PdfUnavailableError)) continue;
      }
    }
    const over = Math.max(0, pdfs.length - MAX_GUIDES);
    if (unreadGuides + over) {
      const n = unreadGuides + over;
      out.partialReasons.push(`${n} ${n === 1 ? 'guide (PDF) in the package' : 'guides (PDFs) in the package'} couldn't be read.`);
    }
  }

  out.counts.screens = out.units.filter((u) => u.kind === 'screen').length;
  out.found = out.units.length > 0 || out.pageBlocks.size > 0;
  return out;
}
