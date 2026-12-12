/**
 * Which authoring tool made the package (v2 docs/ai-tutor/08 step 1), from
 * file names and data markers only — nothing is run. Reads at most a few small
 * files through the package budget.
 */
import { visibleText } from './html-visible';
import type { ManifestSco } from './manifest';
import type { PackageFiles } from './package-files';
import type { ScormTool } from './scorm.types';

const base = (p: string) => (p.split('/').pop() ?? p).toLowerCase();
const endsWith = (files: string[], tail: string) => files.find((f) => f.toLowerCase() === tail || f.toLowerCase().endsWith(`/${tail}`)) ?? null;

/** Storyline's data file (`html5/data/js/data.js`), when present. */
export function storylineDataPath(files: string[]): string | null {
  return endsWith(files, 'html5/data/js/data.js');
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
const PAGE = /\.html?$/i;
const NON_CONTENT = /\.(?:xml|xsd|dtd|txt|md|ico)$/i;

export async function detectTool(files: PackageFiles, scos: ManifestSco[]): Promise<ScormTool> {
  const all = files.files;
  const dataJs = storylineDataPath(all);
  if (dataJs) {
    const text = await files.text(dataJs, 'data');
    if (text && text.includes('globalProvideData(')) return 'storyline';
  }
  for (const c of riseDataCandidates(all)) {
    if (!/(^|\/)scormcontent\//i.test(c)) continue;
    const text = await files.text(c, 'data');
    if (text && /__jsonp\s*\(|__resolveJsonp\s*\(|courseData\s*=\s*deserialize\s*\(/.test(text)) return 'rise';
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
        if (text && REMOTE_LAUNCH.some((re) => re.test(text))) return 'hosted';
      }
    }
  }
  const pages = all.filter((f) => PAGE.test(f));
  if (all.some((f) => MEDIA.test(f)) && pages.length <= 3) return 'video';
  return 'html';
}
