/**
 * Adobe Captivate (classic HTML5 output). Pure apart from the budgeted file
 * reads; no package code runs.
 *
 * Captivate keeps almost no slide text as text: `assets/js/CPM.js` is a
 * JavaScript object literal (not JSON) whose accessibility strings
 * (`accstr`) are mostly empty, and what a learner sees is drawn from picture
 * files (`dr/`) with narration in sound files (`ar/`). So this reader only
 * builds the slide list and maps the files to slides; the text comes from the
 * vision and speech step (scorm/unit-media.ts).
 *
 *  - Slide order: the `slides:'Slide4006,Slide4133,…'` list of the project
 *    (the player's order). No list → `found: false` (the generic reader runs).
 *  - A slide's part of CPM.js is the text from its `SlideNNNN:{` key to the
 *    next slide's key; its title is the first `lb:'…'` in that part, and any
 *    non-empty `accstr:'…'` there is read as text.
 *  - Its pictures and sounds: every quoted `dr/…`, `ar/…`, `vr/…` file name
 *    in its part; then files whose name carries the slide's number
 *    (`ar/4006.mp3`, `dr/4006_1.png`).
 *  - Quiz slides (a question type `qtp:` / `qs:` / quiz keys in its part, or
 *    a quiz-only title) are dropped and counted.
 *
 * Checked against the shapes of two Captivate 11 packages' CPM.js (2026-12-12,
 * reader s2 notes); the media naming, the question keys and Captivate 12+
 * output are unverified.
 */
import { scanStringLiteral } from '../js-literal';
import { dirOf } from '../package-files';
import { isQuizOnlyTitle } from '../scorm-quarantine';
import type { ReaderContext, ReaderOutput, ScormUnit } from '../scorm.types';
import { AUDIO_EXT, unitMedia } from '../unit-media';
import { PICTURE_EXT } from '../../vision/image-info';
import { tidy } from '../../extractors/html-text';
import { stripInvisible } from '../../text-hygiene';

const SLIDE_LIST = /\bslides\s*:\s*(['"])((?:Slide\d+\s*,?\s*)+)\1/;
const SLIDE_KEY = /(?:^|[,{\s])(['"]?)(Slide\d+)\1\s*:\s*\{/g;
const QUIZ_KEYS = /\b(?:qtp|qs|qnq|quizInfo|questionInfo|qtpr|rcl|anstxt)\s*:/;
const MEDIA_REF = /(['"])((?:[^'"\s]*\/)?(?:dr|ar|vr)\/[^'"\s]{1,160})\1/g;

/** The CPM.js file (assets/js/CPM.js), when present. */
export function captivateDataPath(files: string[]): string | null {
  const all = files.filter((f) => f.toLowerCase() === 'assets/js/cpm.js' || f.toLowerCase().endsWith('/assets/js/cpm.js'));
  return all.sort((a, b) => a.split('/').length - b.split('/').length)[0] ?? null;
}

/** Every `key:'string'` value in a part of the data, decoded by the literal scanner (never run), cleaned, de-duplicated. */
function allStrings(part: string, key: string): string[] {
  const out: string[] = [];
  for (const m of part.matchAll(new RegExp(`\\b${key}\\s*:\\s*(?=['"])`, 'g'))) {
    const lit = scanStringLiteral(part, (m.index ?? 0) + m[0].length);
    const t = lit ? tidy(stripInvisible(lit.value.replace(/<[^>]*>/g, ' '))) : '';
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

const firstString = (part: string, key: string): string | null => allStrings(part, key)[0] ?? null;

export async function readCaptivate(ctx: ReaderContext): Promise<ReaderOutput> {
  const { files, sco, tally } = ctx;
  const path = captivateDataPath(files.files);
  const js = path ? await files.text(path, 'data') : null;
  const list = js ? SLIDE_LIST.exec(js) : null;
  if (!path || !js || !list) return { found: false, units: [], partialReasons: [] };
  const order = list[2].split(',').map((x) => x.trim()).filter(Boolean);
  if (!order.length) return { found: false, units: [], partialReasons: [] };

  // Each slide's part of the data: from its key to the next slide's key.
  const keys = [...js.matchAll(SLIDE_KEY)].map((m) => ({ id: m[2], at: m.index ?? 0 }));
  const parts = new Map<string, string>();
  keys.forEach((k, i) => {
    if (!parts.has(k.id)) parts.set(k.id, js.slice(k.at, keys[i + 1]?.at ?? Math.min(js.length, k.at + 200_000)));
  });
  // The package root: CPM.js sits in assets/js/, media in assets/dr|ar|vr or beside index.html.
  const assetsDir = dirOf(dirOf(path));
  const root = dirOf(assetsDir);
  const mediaFiles = files.files.filter((f) => /(^|\/)(?:dr|ar|vr)\//i.test(f) && (PICTURE_EXT.test(f) || AUDIO_EXT.test(f)));

  const units: ScormUnit[] = [];
  for (const [i, id] of order.entries()) {
    const part = parts.get(id) ?? '';
    const title = firstString(part, 'lb');
    if (QUIZ_KEYS.test(part)) {
      tally.questions++;
      continue;
    }
    if (isQuizOnlyTitle(title)) {
      tally.parts++;
      continue;
    }
    const refs = [...part.matchAll(MEDIA_REF)].map((m) => m[2]);
    const num = /(\d+)$/.exec(id)?.[1];
    if (num) {
      const byName = new RegExp(`(?:^|[^0-9])${num}(?:[^0-9]|$)`);
      for (const f of mediaFiles) if (byName.test(f.split('/').pop() ?? '') && !refs.includes(f)) refs.push(f);
    }
    const text = allStrings(part, 'accstr').filter((t) => t !== title);
    units.push({
      scoId: sco.scoId, scoTitle: sco.title, kind: 'slide', index: i + 1, title, toolRef: id,
      blocks: text.map((t) => ({ text: t, kind: 'paragraph' as const })),
      media: unitMedia(files, refs, [assetsDir, root, '']),
    });
  }
  return { found: true, units, partialReasons: [] };
}
