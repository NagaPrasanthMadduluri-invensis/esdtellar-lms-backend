/**
 * Which authoring tool made the package (v2 docs/ai-tutor/08 step 1), from
 * file names and data markers only — nothing is run. Reads at most a few small
 * files through the package budget.
 */
import { templateSections, visibleText } from './html-visible';
import type { ManifestSco } from './manifest';
import type { PackageFiles } from './package-files';
import type { ScormTool } from './scorm.types';

/**
 * A page whose own inline scripts carry the course as data (one-file custom
 * courses: `const BRANCHES = { A:{ text:"…" } }`): string literals of prose
 * add up to this many characters. Such a page is not a launcher, even when it
 * also opens a website.
 */
const INLINE_DATA_PROSE = 400;
function inlineDataProse(html: string): number {
  let n = 0;
  for (const m of html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    for (const lit of m[1].matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n]){30,})\1/g)) {
      if ((lit[2].match(/\p{L}{2,}/gu)?.length ?? 0) >= 6) n += lit[2].length;
    }
  }
  return n;
}

const base = (p: string) => (p.split('/').pop() ?? p).toLowerCase();
const endsWith = (files: string[], tail: string) => files.find((f) => f.toLowerCase() === tail || f.toLowerCase().endsWith(`/${tail}`)) ?? null;

/**
 * Storyline's data file (`html5/data/js/data.js`), when present: the
 * shallowest one, so a package's own course wins over a Storyline block
 * published inside it.
 */
export function storylineDataPath(files: string[]): string | null {
  const all = files.filter((f) => f.toLowerCase() === 'html5/data/js/data.js' || f.toLowerCase().endsWith('/html5/data/js/data.js'));
  return all.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0] ?? null;
}

/** Files that may hold a Rise course, best first. */
export function riseDataCandidates(files: string[]): string[] {
  const inRise = files.filter((f) => /(^|\/)scormcontent\//i.test(f));
  const pool = inRise.length ? inRise : files;
  const pick = (name: string) => pool.filter((f) => base(f) === name);
  return [...pick('runtime-data.js'), ...pick('und.js'), ...pool.filter((f) => /(^|\/)scormcontent\/index\.html?$/i.test(f))];
}

/**
 * A page or script that loads its course from another site (Elucidat "SCORM
 * for LMS" and similar launchers): a remote frame or script, a redirect, or a
 * launch/course URL setting. A plain link to a website does not count.
 */
const REMOTE_LAUNCH = [
  /<(?:iframe|frame)\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i,
  /\blocation(?:\.href)?\s*=\s*["'`]\s*https?:\/\//i,
  /\blocation\.(?:replace|assign)\s*\(\s*["'`]\s*https?:\/\//i,
  /\bwindow\.open\s*\(\s*["'`]\s*https?:\/\//i,
  /\b(?:launch|course|content|remote|player)_?(?:url|uri|link|path)\b["']?\s*[:=]\s*["'`]\s*https?:\/\//i,
];
/** A launcher shows next to no text of its own. */
const LAUNCHER_MAX_TEXT = 300;

const MEDIA = /\.(?:mp4|m4v|webm|mov)$/i;
/** A "video package" shows little text of its own; more than this is a course with a video in it. */
const VIDEO_MAX_TEXT = 600;
/** Rise course data markers. */
const RISE_DATA = /__jsonp\s*\(|__resolveJsonp\s*\(|courseData\s*=\s*deserialize\s*\(/;
const PAGE = /\.html?$/i;
const NON_CONTENT = /\.(?:xml|xsd|dtd|txt|md|ico)$/i;

export async function detectTool(files: PackageFiles, scos: ManifestSco[]): Promise<ScormTool> {
  const all = files.files;
  // Rise first: a Rise course with Storyline blocks also ships
  // `assets/<id>/html5/data/js/data.js` for each block. Rise's SCORM export
  // keeps the course under `scormcontent/`; its web export has
  // `locales/und.js` beside `lib/rise/` at the root.
  for (const c of riseDataCandidates(all)) {
    const inScorm = /(^|\/)scormcontent\//i.test(c);
    if (!inScorm && !(base(c) === 'und.js' && all.some((f) => /(^|\/)lib\/rise\//i.test(f)))) continue;
    const text = await files.text(c, 'data');
    if (text && RISE_DATA.test(text)) return 'rise';
  }
  const dataJs = storylineDataPath(all);
  if (dataJs) {
    const text = await files.text(dataJs, 'data');
    if (text && text.includes('globalProvideData(')) return 'storyline';
  }
  if (all.some((f) => base(f) === 'h5p.json') || endsWith(all, 'content/content.json')) return 'h5p';
  for (const sco of scos) {
    if (!sco.href || sco.remote || !files.has(sco.href)) continue;
    const text = await files.text(sco.href);
    if (text && /\bH5PIntegration\s*=/.test(text)) return 'h5p';
  }
  if (endsWith(all, 'assets/js/cpm.js')) return 'captivate';
  if (endsWith(all, 'data/player.js') && all.some((f) => /(^|\/)data\/slide\d+\.js$/i.test(f))) return 'ispring';
  if (all.some((f) => /^trivantis.*\.js$/i.test(base(f)))) return 'lectora';

  // A launcher: almost nothing inside, and the launch page points at another site.
  const content = all.filter((f) => !NON_CONTENT.test(f));
  if (content.length <= 6) {
    const pages = content.filter((x) => PAGE.test(x));
    const ownText = (await Promise.all(pages.map((p) => files.text(p))))
      .reduce((n, t) => n + (t ? visibleText(t).blocks.reduce((m, b) => m + b.text.length, 0) : 0), 0);
    if (ownText <= LAUNCHER_MAX_TEXT) {
      for (const f of content.filter((x) => PAGE.test(x) || /\.js$/i.test(x))) {
        const text = await files.text(f);
        if (text && REMOTE_LAUNCH.some((re) => re.test(text))) {
          const prose = (await Promise.all(pages.map((p) => files.text(p)))).reduce((m, t) => m + (t ? inlineDataProse(t) : 0), 0);
          if (prose < INLINE_DATA_PROSE) return 'hosted';
        }
      }
    }
  }
  const pages = all.filter((f) => PAGE.test(f));
  if (all.some((f) => MEDIA.test(f)) && pages.length <= 3) {
    // Only when the pages say next to nothing (templates included): a page of
    // text with a clip in it is a course.
    let text = 0;
    let screens = 0;
    for (const p of pages) {
      const t = await files.text(p);
      if (!t) continue;
      text += visibleText(t, { templates: true }).blocks.reduce((m, b) => m + b.text.length, 0);
      screens += templateSections(t).filter((s) => s.title).length;
    }
    // Several titled screens (templates) make it a course, however short.
    if (text <= VIDEO_MAX_TEXT && screens < 2) return 'video';
  }
  return 'html';
}
