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
 *    Storyline's own default names ("Rectangle 23", "Text Box 2"), image file
 *    names ("CC.png") and variable references ("%_player.Score%",
 *    "^%^gblCount^%^") are not text and are skipped.
 *
 * Checked on published packages (Storyline 3.13–3.73, 2018–2023):
 *  - the player's own prompt slides sit in "message scenes"
 *    (`isMessageScene: true`, ids `MsgScene_…` / `PromptScene`); they have no
 *    slide file and are not course slides: never read, never numbered;
 *  - a question slide carries `interactions: [{kind:'interaction', lmsId:
 *    'MultiChoice', choices:[{lmstext}], …}]` on its data.js entry; the slide's
 *    own `lmsId` is just "Slide7";
 *  - a results slide's file holds the quiz actions (`setquizcomplete`,
 *    `resetquiz`, `setdrawreview`, a `quizRef`);
 *  - question banks: `slideBank.slides[]` (drawn by a scene's `slidedraws`)
 *    are never numbered slides; each one with a question is counted.
 *
 * Quarantine before any text is taken: a question slide (interactions, an
 * lmsId naming an interaction type, a kind/type saying question/quiz/survey,
 * or any answer-key object in its data or its file) is dropped whole and
 * counted as one question; results slides and slides titled only as a quiz
 * ("Assessment", "Final quiz") are dropped as quiz parts. A title that merely
 * mentions the word ("Phases of the Micro Assessment") is content. Numbering
 * follows the player (quiz slides keep their numbers).
 *
 * The format is undocumented and changes between builds; unknown shapes fall
 * back to the generic HTML reader rather than guess.
 */
import { stripInvisible } from '../../text-hygiene';
import { tidy } from '../../extractors/html-text';
import { snippetText, type VisibleBlock } from '../html-visible';
import { decodeDataString, findCalls } from '../js-literal';
import { dirOf, joinPath } from '../package-files';
import { holdsAnswerKey, isQuizOnlyTitle } from '../scorm-quarantine';
import { storylineDataPath } from '../detect';
import type { ReaderContext, ReaderOutput, ScormUnit } from '../scorm.types';
import { mediaStrings, unitMedia } from '../unit-media';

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

/** The player's prompt scenes (resume, invalid answer …): not course slides. */
const isMessageScene = (scene: Obj) =>
  scene.isMessageScene === true || /^(?:MsgScene_|PromptScene$)/.test(String(scene.id ?? ''));

/** Quiz actions that only a results slide carries. */
const RESULT_ACTIONS = /^(?:setquizcomplete|resetquiz|setdrawreview|submitresults|reviewquiz)$/i;

/** True when the slide file holds a results slide's quiz actions. */
function hasResultActions(v: unknown, depth = 0): boolean {
  if (depth > 80 || !v || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some((x) => hasResultActions(x, depth + 1));
  const o = v as Obj;
  if (typeof o.kind === 'string' && RESULT_ACTIONS.test(o.kind)) return true;
  if ('quizRef' in o) return true;
  return Object.values(o).some((x) => hasResultActions(x, depth + 1));
}

/** Storyline's default object names, file names and variable references: not learner text. */
const DEFAULT_NAME =
  /^(?:rectangle|rounded rectangle|oval|circle|triangle|isosceles triangle|right triangle|line|straight connector|elbow connector|arrow|right arrow|left arrow|up arrow|down arrow|left-right arrow|up-down arrow|chevron|pentagon|hexagon|heptagon|octagon|decagon|plus|minus|multiply|division|equal|not equal|explosion|vertical scroll|horizontal scroll|scroll|cross|heart|cloud|frame|donut|block arc|moon|sun|cube|wave|double wave|teardrop|bracket|brace|flowchart[\\w :-]*|star|polygon|freeform|freeform hotspot|rectangular hotspot|oval hotspot|hotspot|text box|textbox|title|picture|image|group|button|radio button|check ?box|slider|dial|marker|scrolling panel|input field|text entry|shape|callout|content placeholder|text placeholder|character|video|web object|cc|zoom region|mouse|trigger)\s*\d*$/i;
const FILE_NAME = /^[^/\\]{1,120}\.(?:png|jpe?g|gif|svg|bmp|emf|wmf|mp3|mp4|wav|m4a|webm|swf|ttf|woff2?)$/i;
const VARIABLE_REF = /%[A-Za-z_][\w.]*%|\^%\^/;

export function isSlideText(t: string): boolean {
  if (t.length < 3 && !/[A-Za-z]{2}/.test(t)) return false; // "01", "X", "2"
  if (DEFAULT_NAME.test(t) || FILE_NAME.test(t) || VARIABLE_REF.test(t)) return false;
  return !/^page\s*\d+\s*(?:of|\/)\s*\d+$/i.test(t); // the course's own page counter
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
  const scenes = Array.isArray(data.scenes) ? (data.scenes as unknown[]).filter(isObj).filter((sc) => !isMessageScene(sc)) : [];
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

const hasInteractions = (r: Obj) => Array.isArray(r.interactions) && r.interactions.length > 0;

/** From the data.js entry alone (the slide file is checked again after reading). */
function classify(s: SlideInfo): SlideClass {
  const r = s.raw;
  const kind = [r.kind, r.type, r.slideType, r.slidetype].map((v) => (typeof v === 'string' ? v : '')).join(' ');
  if (/result/i.test(kind) || /^results?\b/i.test(s.title ?? '')) return 'result';
  if (/question|quiz|survey|interaction/i.test(kind)) return 'question';
  if (hasInteractions(r)) return 'question';
  const lmsId = str(r.lmsId) ?? str(r.lmsid);
  if (lmsId && QUESTION_ID.test(lmsId)) return 'question';
  if (holdsAnswerKey(r)) return 'question';
  if (isQuizOnlyTitle(s.sceneTitle) || isQuizOnlyTitle(s.title)) return 'quizPart';
  return 'content';
}

/** Question-bank slides (drawn into a quiz at run time): each one holding a question counts once. */
function bankQuestions(data: Obj): number {
  const bank = isObj(data.slideBank) ? data.slideBank : null;
  const slides = bank && Array.isArray(bank.slides) ? (bank.slides as unknown[]).filter(isObj) : [];
  return slides.filter((s) => hasInteractions(s) || holdsAnswerKey(s)).length;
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
        if (t && !seen.has(t) && isSlideText(t)) {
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

/**
 * `assetLib` entries of data.js (`{ id, url }`), so a slide object that names
 * its picture or sound by `assetId` can be resolved (shape unverified on real
 * packages; slide files seen so far carry the `url` itself).
 */
function assetLibrary(data: Obj): Map<string, string> {
  const lib = new Map<string, string>();
  for (const key of ['assetLib', 'assetlib', 'assets']) {
    const list = Array.isArray(data[key]) ? (data[key] as unknown[]).filter(isObj) : [];
    for (const a of list) {
      const id = a.id ?? a.assetId;
      const url = str(a.url) ?? str(a.src) ?? str(a.path);
      if ((typeof id === 'string' || typeof id === 'number') && url) lib.set(String(id), url);
    }
  }
  return lib;
}

/** Picture / sound references of one slide: file names in its data, and `assetId`s through the library. */
function slideMediaRefs(slide: Obj | null, raw: Obj, lib: Map<string, string>): string[] {
  const refs = [...mediaStrings(slide), ...mediaStrings(raw)];
  const walk = (v: unknown, depth: number) => {
    if (depth > 60 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    for (const [k, val] of Object.entries(v as Obj)) {
      if (/^assetid$/i.test(k) && (typeof val === 'string' || typeof val === 'number')) {
        const url = lib.get(String(val));
        if (url && !refs.includes(url)) refs.push(url);
      } else walk(val, depth + 1);
    }
  };
  if (lib.size) walk(slide, 0);
  return refs;
}

/**
 * Read a Storyline course. `dataPath` defaults to the package's own
 * `html5/data/js/data.js`; Rise passes the data file of a Storyline block it
 * embeds (`scormcontent/assets/<id>/html5/data/js/data.js`).
 */
export async function readStoryline(ctx: ReaderContext, dataPath = storylineDataPath(ctx.files.files)): Promise<ReaderOutput> {
  const { files, sco, tally } = ctx;
  const dataJs = dataPath ? await files.text(dataPath, 'data') : null;
  const data = dataJs ? providedData(dataJs, 'data') : null;
  if (!dataPath || !data) return { found: false, units: [], partialReasons: [] };
  const slides = slidesInOrder(data);
  if (!slides.length) return { found: false, units: [], partialReasons: [] };

  const jsDir = dirOf(dataPath);
  // story.html's folder: Storyline writes media URLs relative to it ("story_content/…").
  const storyDir = dirOf(dirOf(dirOf(jsDir)));
  const lib = assetLibrary(data);
  const units: ScormUnit[] = [];
  let missing = 0;
  tally.questions += bankQuestions(data);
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
    if (slide && hasResultActions(slide)) {
      tally.parts++;
      continue;
    }
    const { lines, notes } = slide ? slideText(slide) : { lines: [], notes: null };
    const blocks: VisibleBlock[] = lines.map((text) => ({ text, kind: 'paragraph' as const }));
    if (notes) blocks.push({ text: `Notes: ${notes}`, kind: 'paragraph' });
    units.push({
      scoId: sco.scoId, scoTitle: sco.title, kind: 'slide', index: i + 1,
      title: s.title, toolRef: s.id, blocks,
      media: unitMedia(files, slideMediaRefs(slide, s.raw, lib), [storyDir, jsDir]),
    });
  }
  const partialReasons = missing
    ? [`${missing} ${missing === 1 ? "slide's" : "slides'"} data could not be read.`]
    : [];
  return { found: true, units, partialReasons };
}
