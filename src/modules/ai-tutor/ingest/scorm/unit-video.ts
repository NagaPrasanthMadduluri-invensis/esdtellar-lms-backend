/**
 * Videos inside a package, mapped to the unit (page) that shows them, and
 * their sidecar caption files. Static only: nothing in the package is run.
 *
 * A page's videos are found three ways, in this order:
 *  1. `<video src>` / `<source src>` (html-visible.ts, quiz containers left out);
 *  2. quoted file names ending .mp4/.m4v/.webm/.mov anywhere in the page's own
 *     markup and inline scripts — player configs such as video.js
 *     `data-setup`, JW Player / Plyr / MediaElement `file:` / `src:` settings,
 *     `<a href>` / `<embed>` / `<object>` (JSON `\/` escapes and `&quot;` undone);
 *  3. when the page names none, the same quoted names in the local scripts it
 *     loads (a `player-config.js`), read as text through the package budget.
 * A name counts only when it resolves to a file in the package, so a remote
 * stream or a stray string is never a video. A `<video>` whose file is not in
 * the package is counted as missing.
 *
 * Captions: a `<track>` of the video (kind captions/subtitles or none), else a
 * .vtt/.srt the page's player config names when the page has one video, else
 * a file beside the video with the same name (`clip.vtt`, `clip.en.vtt`,
 * `clip_en.srt`), else the only caption file in the video's folder when the
 * folder has only that one video.
 */
import type { PageVideo } from './html-visible';
import { dirOf, type PackageFiles } from './package-files';
import { resolveMedia } from './unit-media';

export const VIDEO_EXT = /\.(?:mp4|m4v|webm|mov)$/i;
export const CAPTION_EXT = /\.(?:vtt|srt)$/i;
/** At most this many videos are read per package; the rest are named in the reason. */
export const MAX_PACKAGE_VIDEOS = 20;
/** Local scripts a page loads that are scanned for player configs (when the page names no video). */
const MAX_SCRIPTS_SCANNED = 8;
/** Vendor and LMS-wrapper scripts never hold a course's video list. */
const VENDOR_SCRIPT = /(?:^|\/)(?:jquery|bootstrap|video(?:js)?|plyr|hls|dash|mediaelement|jwplayer|scormdriver|scorm_?api|apiwrapper|pipwerks|lms)[^/]*\.js$/i;

/** A video a unit shows, and the caption file beside it (package paths). */
export interface UnitVideo {
  path: string;
  captions: string | null;
}

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:|^\/\//i.test(s);

/** Quoted relative file names with this extension in markup or script text (never run). */
export function quotedRefs(text: string, ext: 'video' | 'captions'): string[] {
  const tail = ext === 'video' ? 'mp4|m4v|webm|mov' : 'vtt|srt';
  const plain = text.replace(/\\\//g, '/').replace(/&quot;/gi, '"').replace(/&#0*39;|&apos;/gi, "'");
  const re = new RegExp(`(["'\`])\\s*([^"'\`\\s<>()]{1,300}?\\.(?:${tail}))(?:[?#][^"'\`\\s<>]*)?\\s*\\1`, 'gi');
  const out: string[] = [];
  for (const m of plain.matchAll(re)) {
    const ref = m[2];
    if (!isUrl(ref) && !out.includes(ref)) out.push(ref);
  }
  return out;
}

/** Local `<script src>` files a page loads (relative to the page). */
function scriptSources(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*(["'])([^"']{1,300})\1/gi)) {
    const ref = m[2].trim();
    if (!isUrl(ref) && /\.js(?:[?#].*)?$/i.test(ref) && !out.includes(ref)) out.push(ref);
  }
  return out;
}

/**
 * The caption file of a video: a hinted `<track>` / player-config file, else a
 * same-named .vtt/.srt beside it, else the folder's only caption file when the
 * folder holds just this one video. Null when there is none.
 */
export function sidecarCaptions(files: PackageFiles, video: string, hints: string[] = []): string | null {
  for (const h of hints) if (CAPTION_EXT.test(h) && files.has(h)) return files.resolve(h);
  const dir = dirOf(video);
  const name = (p: string) => (p.split('/').pop() ?? p);
  const base = name(video).replace(VIDEO_EXT, '').toLowerCase();
  const inDir = files.files.filter((f) => dirOf(f) === dir);
  const captions = inDir.filter((f) => CAPTION_EXT.test(f));
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const same = new RegExp(`^${esc}(?:[._-]([a-z]{2,3}(?:[-_][a-z]{2,4})?))?\\.(vtt|srt)$`, 'i');
  const rank = (f: string) => {
    const m = same.exec(name(f))!;
    const lang = (m[1] ?? '').toLowerCase();
    return (lang === '' ? 0 : lang.startsWith('en') ? 1 : 2) * 2 + (m[2].toLowerCase() === 'vtt' ? 0 : 1);
  };
  const named = captions.filter((f) => same.test(name(f))).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  if (named.length) return named[0];
  if (captions.length === 1 && inDir.filter((f) => VIDEO_EXT.test(f)).length === 1) return captions[0];
  return null;
}

/**
 * A page's videos (package paths, in page order) with their caption files,
 * and how many `<video>` files it names that are not in the package.
 */
export async function pageVideos(
  files: PackageFiles,
  page: string,
  html: string,
  parsed: PageVideo[],
): Promise<{ videos: UnitVideo[]; missing: number }> {
  const bases = [dirOf(page), ''];
  const videos: UnitVideo[] = [];
  const seen = new Set<string>();
  let missing = 0;
  const add = (path: string, hints: string[]) => {
    if (seen.has(path)) return;
    seen.add(path);
    videos.push({ path, captions: sidecarCaptions(files, path, hints) });
  };
  const resolveAll = (refs: string[]) => refs.map((r) => resolveMedia(files, r, bases)).filter((p): p is string => !!p);

  for (const v of parsed) {
    const found = v.sources.map((s) => resolveMedia(files, s, bases)).find((p): p is string => !!p && VIDEO_EXT.test(p));
    if (found) add(found, resolveAll(v.tracks));
    else if (v.sources.some((s) => VIDEO_EXT.test(s.replace(/[?#].*$/, '')))) missing++;
  }

  // Player configs in the page itself, else in the local scripts it loads.
  let refs = quotedRefs(html, 'video');
  let captionRefs = quotedRefs(html, 'captions');
  let scriptBases = bases;
  if (!videos.length && !refs.length) {
    for (const src of scriptSources(html).slice(0, MAX_SCRIPTS_SCANNED)) {
      const path = resolveMedia(files, src, bases);
      if (!path || VENDOR_SCRIPT.test(path)) continue;
      const text = await files.text(path, 'data');
      if (!text) continue;
      refs = [...refs, ...quotedRefs(text, 'video')];
      captionRefs = [...captionRefs, ...quotedRefs(text, 'captions')];
      // Paths in a script are relative to the page that runs it; the script's folder is tried too.
      scriptBases = [...new Set([...bases, dirOf(path)])];
    }
  }
  const configVideos = refs.map((r) => resolveMedia(files, r, scriptBases)).filter((p): p is string => !!p && VIDEO_EXT.test(p));
  const configCaptions = captionRefs.map((r) => resolveMedia(files, r, scriptBases)).filter((p): p is string => !!p);
  const single = new Set([...videos.map((v) => v.path), ...configVideos]).size === 1;
  for (const p of configVideos) add(p, single ? configCaptions : []);
  // A caption hint found in the config also serves a lone <video> without a <track>.
  if (single && videos.length === 1 && !videos[0].captions && configCaptions.length) {
    videos[0].captions = sidecarCaptions(files, videos[0].path, configCaptions);
  }
  return { videos, missing };
}

/** Every video file in the package, shallowest first (a "video package" whose page names none). */
export function packageVideos(files: PackageFiles): UnitVideo[] {
  return files.files
    .filter((f) => VIDEO_EXT.test(f))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .map((path) => ({ path, captions: sidecarCaptions(files, path) }));
}
