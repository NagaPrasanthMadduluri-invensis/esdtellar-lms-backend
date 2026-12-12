/**
 * Articulate Storyline 360 (v2 docs/ai-tutor/08 "Per tool"). Pure apart from
 * the budgeted file reads; no package code runs.
 *
 *  - `html5/data/js/data.js`: `globalProvideData('data', '<json>')` → scenes,
 *    slides (id, title, lmsId), `slideMap.slideRefs` order, quizzes.
 *  - `html5/data/js/<slideId>.js`: `globalProvideData('slide', '<json>')` →
 *    readable text from every `altText` (the accessibility text Storyline
 *    writes for each text box and image), in object order, de-duplicated
 *    (states repeat it); slide notes when a `notes` / `slideNotes` key exists.
 *
 * Quarantine before any text is taken: a question slide (lmsId naming an
 * interaction type, a kind/type saying question/quiz/survey, or any answer-key
 * object in its data) is dropped whole and counted as one question; results
 * slides and other slides of a scene titled like a quiz are dropped as quiz
 * parts. Numbering follows the player (quiz slides keep their numbers).
 *
 * The format is undocumented and changes between builds; unknown shapes fall
 * back to the generic HTML reader rather than guess.
 */
import { stripInvisible } from '../../text-hygiene';
import { tidy } from '../../extractors/html-text';
import { snippetText, type VisibleBlock } from '../html-visible';
import { decodeDataString, findCalls } from '../js-literal';
import { dirOf, joinPath } from '../package-files';
import { holdsAnswerKey, isQuizTitle } from '../scorm-quarantine';
import { storylineDataPath } from '../detect';
import type { ReaderContext, ReaderOutput, ScormUnit } from '../scorm.types';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Storyline question lmsIds / types (interaction kinds). */
const QUESTION_ID =
  /^(?:multi(?:ple)?[\s_-]?choice|multiple[\s_-]?response|pick[\s_-]?(?:one|many)|true[\s_-]?false|matching|match|sequenc|fill[\s_-]?in|numeric|word[\s_-]?bank|hot[\s_-]?spot|drag[\s_-]?(?:and[\s_-]?)?drop|likert|essay|short[\s_-]?answer|freeform|how[\s_-]?many|which[\s_-]?word|ranking|survey|question)/i;

interface SlideInfo {
  id: string;
  title: string | null;
  sceneTitle: string | null;
  raw: Obj;
}

/** The provided data object of a Storyline JS file, or null. */
export function providedData(js: string, kind: 'data' | 'slide'): Obj | null {
  for (const args of findCalls(js, 'globalProvideData')) {
    if (args[0] !== kind || typeof args[1] !== 'string') continue;
    const v = decodeDataString(args[1]);
    if (isObj(v)) return v;
  }
  return null;
}

const lastSeg = (ref: string) => ref.split('.').pop() ?? ref;

function slidesInOrder(data: Obj): SlideInfo[] {
  const scenes = Array.isArray(data.scenes) ? (data.scenes as unknown[]).filter(isObj) : [];
  const byId = new Map<string, SlideInfo>();
  const sceneOrder: SlideInfo[] = [];
  for (const scene of scenes) {
    for (const s of Array.isArray(scene.slides) ? (scene.slides as unknown[]).filter(isObj) : []) {
      const id = str(s.id);
      if (!id || byId.has(id)) continue;
      const info: SlideInfo = { id, title: str(s.title), sceneTitle: str(scene.title), raw: s };
      byId.set(id, info);
      sceneOrder.push(info);
    }
  }
  const map = isObj(data.slideMap) ? data.slideMap : null;
  const refs = map && Array.isArray(map.slideRefs) ? (map.slideRefs as unknown[]) : [];
  const ordered: SlideInfo[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    const ref = isObj(r) ? str(r.id) : str(r);
    const info = ref ? byId.get(lastSeg(ref)) : undefined;
    if (info && !seen.has(info.id)) {
      ordered.push(info);
      seen.add(info.id);
    }
  }
  for (const s of sceneOrder) if (!seen.has(s.id)) ordered.push(s);
  return ordered;
}

type SlideClass = 'question' | 'result' | 'quizPart' | 'content';

function classify(s: SlideInfo): SlideClass {
  const r = s.raw;
  const kind = [r.kind, r.type, r.slideType, r.slidetype].map((v) => (typeof v === 'string' ? v : '')).join(' ');
  if (/result/i.test(kind) || /^results?\b/i.test(s.title ?? '')) return 'result';
  if (/question|quiz|survey|interaction/i.test(kind)) return 'question';
  const lmsId = str(r.lmsId) ?? str(r.lmsid);
  if (lmsId && QUESTION_ID.test(lmsId)) return 'question';
  if (holdsAnswerKey(r)) return 'question';
  if (isQuizTitle(s.sceneTitle) || isQuizTitle(s.title)) return 'quizPart';
  return 'content';
}

/** Readable strings of a slide's data, in order: every `altText`, de-duplicated. */
export function slideText(slide: Obj): { lines: string[]; notes: string | null } {
  const lines: string[] = [];
  const seen = new Set<string>();
  let notes: string | null = null;
  const walk = (v: unknown, depth: number) => {
    if (depth > 80 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    for (const [k, val] of Object.entries(v as Obj)) {
      const key = k.toLowerCase();
      if ((key === 'alttext' || key === 'acctext') && typeof val === 'string') {
        const t = tidy(stripInvisible(val));
        if (t && !seen.has(t)) {
          seen.add(t);
          lines.push(t);
        }
      } else if ((key === 'notes' || key === 'slidenotes') && typeof val === 'string' && !notes) {
        notes = snippetText(val) || null;
      } else walk(val, depth + 1);
    }
  };
  walk(slide, 0);
  return { lines, notes };
}

export async function readStoryline(ctx: ReaderContext): Promise<ReaderOutput> {
  const { files, sco, tally } = ctx;
  const dataPath = storylineDataPath(files.files);
  const dataJs = dataPath ? await files.text(dataPath, 'data') : null;
  const data = dataJs ? providedData(dataJs, 'data') : null;
  if (!dataPath || !data) return { found: false, units: [], partialReasons: [] };
  const slides = slidesInOrder(data);
  if (!slides.length) return { found: false, units: [], partialReasons: [] };

  const jsDir = dirOf(dataPath);
  const units: ScormUnit[] = [];
  let missing = 0;
  for (const [i, s] of slides.entries()) {
    const cls = classify(s);
    if (cls === 'question') {
      tally.questions++;
      continue;
    }
    if (cls !== 'content') {
      tally.parts++;
      continue;
    }
    const path = files.resolve(joinPath(jsDir, `${s.id}.js`)) ?? (str(s.raw.html5url) ? files.resolve(joinPath(dirOf(dirOf(jsDir)), str(s.raw.html5url)!)) : null);
    const js = path ? await files.text(path, 'data') : null;
    const slide = js ? providedData(js, 'slide') : null;
    if (!slide) missing++;
    if (slide && holdsAnswerKey(slide)) {
      tally.questions++;
      continue;
    }
    const { lines, notes } = slide ? slideText(slide) : { lines: [], notes: null };
    const blocks: VisibleBlock[] = lines.map((text) => ({ text, kind: 'paragraph' as const }));
    if (notes) blocks.push({ text: `Notes: ${notes}`, kind: 'paragraph' });
    units.push({
      scoId: sco.scoId, scoTitle: sco.title, kind: 'slide', index: i + 1,
      title: s.title, toolRef: s.id, blocks,
    });
  }
  const partialReasons = missing
    ? [`${missing} ${missing === 1 ? "slide's" : "slides'"} data could not be read.`]
    : [];
  return { found: true, units, partialReasons };
}
