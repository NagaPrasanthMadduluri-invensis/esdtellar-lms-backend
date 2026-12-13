/**
 * Script-data courses (v2 docs/ai-tutor/08, reader s5). Pure: values in,
 * text out; nothing is run.
 *
 * Custom and AI-generated players keep the whole course as DATA in their own
 * scripts and draw it in the browser — `window.COURSE = { modules:[{ screens:[…] }] }`,
 * `window.VIDEOS = { welcome:{ scenes:[{ say:[…] }] } }`, `const BRANCHES = {…}`
 * inline in a one-file package. The page itself says "Loading course…". The
 * literals are read by the strict scanner (js-literal.ts `dataAssignments`)
 * and walked here:
 *
 *  - course shape: a list of modules (modules / lessons / chapters / sections /
 *    units / topics) each holding a list of screens (screens / pages / slides /
 *    frames / activities), or a bare list of screens → one unit per module and
 *    per screen, in the data's order;
 *  - video scripts: objects whose `scenes[]` carry narration (`say`,
 *    `narration`, `vo`, `script`) → one script per video id;
 *  - anything else with prose (inline `BRANCHES`, `STEPS`) → loose text of the
 *    page that loads it.
 *
 * Which fields are text is TABLE-DRIVEN and conservative: TEXT_FIELDS are kept
 * at any length, SKIP_FIELDS (styling, engine and media keys) never, and an
 * unknown field is kept only when it holds prose (≥ 40 characters, ≥ 6
 * words). Strings holding markup become their visible words; data: URIs and
 * blobs are dropped.
 *
 * Quarantine runs on the structured data before anything is flattened
 * (scorm-quarantine.ts): a graded test (a variable named like ASSESSMENT /
 * QUIZ / EXAM, a nested `quiz:` / `assessment:` object, a screen of type
 * assessment / quiz / exam) is dropped whole and its questions counted;
 * practice screens (mcq, sort, match, sequence, sjt …) keep only their
 * question / scenario setup; everywhere else option lists, flagged choices,
 * scores and feedback are dropped (branching outcomes without a flag stay —
 * they are the teaching).
 */
import { dropBlobs } from '../text-hygiene';
import { snippetText, type VisibleBlock } from './html-visible';
import {
  CHOICE_FIELDS, isGradedDataName, isPracticeAnswerField, isPracticeAnswerObject, screenQuizRole, SETUP_FIELDS,
  type QuizTally,
} from './scorm-quarantine';

const norm = (k: string) => k.toLowerCase().replace(/[_\-.\s]/g, '');
const MAX_DEPTH = 30;

/** Fields whose strings are teaching text, kept at any length (compared lower-case, without _ - . or spaces). */
export const TEXT_FIELDS = new Set([
  'title', 'heading', 'headline', 'subtitle', 'sub', 'subheading', 'kicker', 'lead', 'intro', 'introduction', 'instructions',
  'instruction', 'body', 'text', 't', 'label', 'desc', 'description', 'example', 'examples', 'objectives', 'objective',
  'takeaways', 'takeaway', 'summary', 'content', 'caption', 'note', 'notes', 'tip', 'tips', 'outcome', 'outcomes', 'explanation',
  'explain', 'consequence', 'consequences', 'result', 'quote', 'definition', 'term', 'prompt', 'q', 'question', 'scenario',
  'situation', 'context', 'setup', 'stem', 'points', 'bullets', 'steps', 'step', 'details', 'detail', 'message', 'tag',
  'keypoints', 'keypoint', 'reflection', 'why', 'how', 'what', 'when', 'who', 'action', 'actions', 'do', 'dont', 'dos', 'donts',
  'items', 'list', 'story', 'case', 'brief', 'goal', 'goals', 'mistake', 'mistakes', 'pitfall', 'pitfalls', 'html', 'markup',
  'say', 'narration', 'voiceover', 'vo', 'script', 'transcript', 'audiotext', 'line', 'lines', 'speaker', 'character',
  'before', 'after', 'good', 'bad', 'better', 'worse', 'principle', 'principles', 'rule', 'rules', 'insight', 'insights',
]);
/** Styling, engine and media fields: never text, never walked. */
export const SKIP_FIELDS = new Set([
  'visual', 'visuals', 'anim', 'anims', 'animation', 'animations', 'icon', 'icons', 'emoji', 'id', 'ids', 'uid', 'key', 'slug',
  'layout', 'phase', 'file', 'files', 'src', 'href', 'url', 'link', 'links', 'image', 'images', 'img', 'picture', 'poster',
  'thumbnail', 'thumb', 'colour', 'color', 'colours', 'colors', 'css', 'style', 'styles', 'class', 'classname', 'classes',
  'theme', 'bg', 'background', 'type', 'kind', 'variant', 'template', 'duration', 'delay', 'time', 'timing', 'x', 'y', 'w',
  'h', 'width', 'height', 'ease', 'easing', 'transition', 'audio', 'sound', 'music', 'font', 'size', 'position', 'pos',
  'order', 'index', 'next', 'goto', 'target', 'route', 'path', 'accent', 'avatar', 'svg', 'status', 'done', 'locked',
  'visible', 'hidden', 'required', 'max', 'min', 'count', 'level', 'tone', 'mood', 'cls', 'ref', 'refs', 'meta', 'config',
  'settings', 'options' /* also a choice list: dropped either way */, 'version', 'lang', 'locale', 'mime', 'ext', 'format',
  'captions', 'caption_file', 'captionfile', 'vtt', 'srt', 'track', 'tracks', 'shape', 'shapes', 'motion', 'camera', 'scene',
]);
/** Narration: kept as running text, not as a list. */
const NARRATION_FIELDS = new Set(['say', 'narration', 'voiceover', 'vo', 'script', 'transcript', 'audiotext', 'lines']);
/** Lists shown under a label of their own. */
const LIST_LABEL: Record<string, string> = {
  objectives: 'Objectives', takeaways: 'Key takeaways', tips: 'Tips', steps: 'Steps', examples: 'Examples', dos: 'Do',
  donts: "Don't", keypoints: 'Key points', mistakes: 'Common mistakes', pitfalls: 'Pitfalls', principles: 'Principles',
  rules: 'Rules', goals: 'Goals', insights: 'Insights',
};
/** Single fields shown with a prefix. */
const PREFIX: Record<string, string> = {
  example: 'Example', tip: 'Tip', note: 'Note', why: 'Why', outcome: 'Outcome', consequence: 'Consequence', explanation: 'Why',
  definition: 'Definition', do: 'Do', dont: "Don't", before: 'Before', after: 'After', good: 'Good', bad: 'Avoid',
  better: 'Better', worse: 'Worse', mistake: 'Common mistake',
};
const TITLE_FIELDS = ['title', 'heading', 'headline', 'name', 'label'];
const MODULE_LISTS = new Set(['modules', 'lessons', 'chapters', 'sections', 'units', 'parts', 'topics', 'weeks', 'days']);
const SCREEN_LISTS = new Set(['screens', 'pages', 'slides', 'frames', 'activities', 'panels']);
const SCENE_LISTS = new Set(['scenes', 'shots', 'beats']);
const VIDEO_REF_FIELDS = new Set(['video', 'videoid', 'videokey', 'videoref', 'clip', 'clipid']);
const RESOURCE_LISTS = new Set(['resources', 'downloads', 'handouts', 'guides', 'materials', 'attachments']);
/** Question-like fields, to count a graded test's questions. */
const QUESTION_FIELDS = new Set(['q', 'question', 'stem', 'prompt']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** A string as text: blobs dropped, markup turned into its visible words, template expressions removed. */
export function cleanString(s: string): string {
  let t = dropBlobs(s);
  if (/<[a-z!/][^>]*>|&(?:[a-z]+|#\d+);/i.test(t)) t = snippetText(t);
  return t.replace(/\{\{[^}]*\}\}|<%[\s\S]*?%>|\$\{[^}]*\}/g, ' ').replace(/[ \t]+/g, ' ').replace(/ *\n\s*/g, '\n').trim();
}

/** A one-word engine value: a file name, a colour, a css function, a camelCase / snake_case id. */
const ENGINE_TOKEN = /^(?:[\w./-]+\.(?:png|jpe?g|gif|svg|webp|mp3|mp4|m4a|wav|json|js|css|html?|pdf|vtt|srt)|#[0-9a-f]{3,8}|(?:rgba?|hsla?|var|calc|url|linear-gradient)\(.*|[a-z]+(?:[A-Z][a-z0-9]*)+|[a-z0-9]+(?:_[a-z0-9]+)+|\d+(?:px|em|rem|%|ms|s|vh|vw)?)$/;

/** A known text field's value worth keeping: has a letter and is not an engine token. */
function keepKnown(t: string): boolean {
  return /\p{L}/u.test(t) && !(!/\s/.test(t) && ENGINE_TOKEN.test(t));
}

/** An unknown field's value worth keeping: prose (≥ 40 characters and ≥ 6 words). */
export function isProse(t: string): boolean {
  return t.length >= 40 && (t.match(/\p{L}{2,}/gu)?.length ?? 0) >= 6 && /\s/.test(t);
}

const endPunct = (s: string) => /[.!?…:;"”’)]$/.test(s);
const sentence = (s: string) => (endPunct(s) ? s : `${s}.`);

interface Ctx {
  tally: QuizTally;
}

/** A field's value counted as a graded test (nested `quiz:` / `assessment:` / `finalTest:`): dropped, its questions counted. */
function gradedField(key: string, v: unknown, ctx: Ctx): boolean {
  if (!(isObj(v) || Array.isArray(v)) || !isGradedDataName(key)) return false;
  countGraded(v, ctx);
  return true;
}

function countGraded(v: unknown, ctx: Ctx): void {
  ctx.tally.gradedTests++;
  ctx.tally.gradedQuestions += countQuestions(v);
}

/** Questions in a graded test: objects with a question field or an answer key (not counted twice when nested). */
export function countQuestions(v: unknown, depth = 0): number {
  if (depth > MAX_DEPTH || !v || typeof v !== 'object') return 0;
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + countQuestions(x, depth + 1), 0);
  const keys = Object.keys(v).map(norm);
  if (keys.some((k) => QUESTION_FIELDS.has(k)) && (keys.some((k) => CHOICE_FIELDS.has(k)) || isPracticeAnswerObject(v))) return 1;
  return Object.values(v).reduce((n: number, x) => n + countQuestions(x, depth + 1), 0);
}

/** Has any string with a letter (so dropping it is worth counting). */
function hasText(v: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof v === 'string') return /\p{L}/u.test(v);
  if (Array.isArray(v)) return v.some((x) => hasText(x, depth + 1));
  if (isObj(v)) return Object.values(v).some((x) => hasText(x, depth + 1));
  return false;
}

/** Keep only the question / scenario setup of a practice item. */
function setupOnly(o: Obj): Obj {
  return Object.fromEntries(Object.entries(o).filter(([k]) => SETUP_FIELDS.has(norm(k))));
}

/** A practice item's answers out: counted once per item. */
function withoutAnswers(o: Obj, ctx: Ctx): Obj {
  if (!isPracticeAnswerObject(o)) return o;
  ctx.tally.practice++;
  return setupOnly(o);
}

/**
 * Lines of a list (no "- " prefix): strings, and objects as one line each
 * ("Label: title. Body. Example: …"), their own lists as indented lines.
 */
function listLines(arr: unknown[], known: boolean, ctx: Ctx, depth: number): string[] {
  const out: string[] = [];
  if (depth > MAX_DEPTH) return out;
  for (const el of arr) {
    if (typeof el === 'string') {
      const t = cleanString(el);
      if (t && (known ? keepKnown(t) : isProse(t))) out.push(t);
    } else if (Array.isArray(el)) out.push(...listLines(el, known, ctx, depth + 1));
    else if (isObj(el)) {
      const { line, sub } = itemParts(withoutAnswers(el, ctx), ctx, depth + 1);
      if (line) out.push(line);
      out.push(...sub.map((s) => `  ${s}`));
    }
  }
  return out;
}

/** An object inside a list → one line plus indented sub-lines. */
function itemParts(o: Obj, ctx: Ctx, depth: number): { line: string; sub: string[] } {
  const segs: Array<{ text: string; key: string }> = [];
  const sub: string[] = [];
  let dropped = false;
  for (const [k, v] of Object.entries(o)) {
    const nk = norm(k);
    if (CHOICE_FIELDS.has(nk) || isPracticeAnswerField(k, v)) {
      if (hasText(v) || typeof v === 'number' || typeof v === 'boolean') dropped = true;
      continue;
    }
    if (SKIP_FIELDS.has(nk) || VIDEO_REF_FIELDS.has(nk)) continue;
    if (gradedField(k, v, ctx)) continue;
    const known = TEXT_FIELDS.has(nk);
    if (typeof v === 'string') {
      const t = cleanString(v);
      if (t && (known ? keepKnown(t) : isProse(t))) segs.push({ text: PREFIX[nk] ? `${PREFIX[nk]}: ${t}` : t, key: nk });
    } else if (Array.isArray(v)) {
      const lines = listLines(v, known, ctx, depth + 1);
      if (!lines.length) continue;
      if (NARRATION_FIELDS.has(nk)) segs.push({ text: lines.join(' '), key: nk });
      else sub.push(...(LIST_LABEL[nk] ? [`${LIST_LABEL[nk]}:`] : []), ...lines.map((l) => (l.startsWith('  ') ? `  ${l}` : `- ${l}`)));
    } else if (isObj(v)) {
      const inner = itemParts(withoutAnswers(v, ctx), ctx, depth + 1);
      if (inner.line) segs.push({ text: inner.line, key: nk });
      sub.push(...inner.sub);
    }
  }
  if (dropped) ctx.tally.practice++;
  if (!segs.length) return { line: '', sub };
  // "Label: rest" when the first part is a short label / tag / term.
  const [first, ...rest] = segs;
  const lead = rest.length && first.text.length <= 60 && !endPunct(first.text) && ['label', 'tag', 'term', 'title', 'heading', 'name', 't'].includes(first.key);
  const body = (lead ? rest : segs).map((s, i, all) => (i < all.length - 1 ? sentence(s.text) : s.text)).join(' ');
  return { line: lead ? `${first.text}: ${body}` : body, sub };
}

/**
 * An object's text, field by field in the data's order: strings as
 * paragraphs, lists as list blocks, nested objects walked. `skip` names
 * fields already used (the unit's title, its screen list).
 */
export function objectBlocks(o: Obj, ctx: Ctx, skip: Set<string> = new Set(), depth = 0, out: VisibleBlock[] = []): VisibleBlock[] {
  if (depth > MAX_DEPTH) return out;
  const obj = depth === 0 ? o : withoutAnswers(o, ctx);
  let dropped = false;
  for (const [k, v] of Object.entries(obj)) {
    const nk = norm(k);
    if (skip.has(nk)) continue;
    if (CHOICE_FIELDS.has(nk) || isPracticeAnswerField(k, v)) {
      if (hasText(v) || typeof v === 'number' || typeof v === 'boolean') dropped = true;
      continue;
    }
    if (SKIP_FIELDS.has(nk) || VIDEO_REF_FIELDS.has(nk)) continue;
    if (gradedField(k, v, ctx)) continue;
    const known = TEXT_FIELDS.has(nk);
    if (typeof v === 'string') {
      const t = cleanString(v);
      if (t && (known ? keepKnown(t) : isProse(t))) out.push({ text: PREFIX[nk] ? `${PREFIX[nk]}: ${t}` : t, kind: 'paragraph' });
    } else if (Array.isArray(v)) {
      const lines = listLines(v, known, ctx, depth + 1);
      if (!lines.length) continue;
      if (NARRATION_FIELDS.has(nk)) out.push({ text: lines.join(' '), kind: 'paragraph' });
      else {
        const label = LIST_LABEL[nk];
        const text = lines.map((l) => (l.startsWith('  ') ? `  ${l}` : `- ${l}`)).join('\n');
        out.push({ text: label ? `${label}:\n${text}` : text, kind: 'list' });
      }
    } else if (isObj(v)) {
      // A flat record (a branch: tag + text) reads as one line; a deeper one is walked field by field.
      const flat = Object.values(v).every((x) => !x || typeof x !== 'object');
      if (flat) {
        const { line } = itemParts(withoutAnswers(v, ctx), ctx, depth + 1);
        if (line) out.push({ text: line, kind: 'paragraph' });
      } else objectBlocks(v, ctx, new Set(), depth + 1, out);
    }
  }
  if (dropped) ctx.tally.practice++;
  return out;
}

const titleOf = (o: Obj): string | null => {
  for (const k of TITLE_FIELDS) {
    const v = o[k];
    if (typeof v === 'string' && cleanString(v)) return cleanString(v).slice(0, 200);
  }
  return null;
};
const listKey = (o: Obj, names: Set<string>): string | null =>
  Object.keys(o).find((k) => names.has(norm(k)) && Array.isArray(o[k]) && (o[k] as unknown[]).some(isObj)) ?? null;

/** "office_etiquette-guide" → "Office etiquette guide". */
export function humanize(name: string): string {
  const t = name.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return t ? t[0].toUpperCase() + t.slice(1) : name;
}

export interface ScriptScreen {
  /** 1-based over the whole course, in order (graded screens keep their numbers). */
  index: number;
  title: string | null;
  blocks: VisibleBlock[];
  /** Video ids the screen plays (`video: "welcome"`). */
  videoRefs: string[];
  ref: string | null;
}

export interface ScriptModule {
  index: number;
  /** False for a bare screen list (no module of its own to cite). */
  real: boolean;
  title: string | null;
  blocks: VisibleBlock[];
  screens: ScriptScreen[];
  ref: string | null;
}

export interface ScriptResource {
  title: string | null;
  file: string;
  desc: string | null;
}

export interface ScriptCourse {
  title: string | null;
  overview: VisibleBlock[];
  modules: ScriptModule[];
  resources: ScriptResource[];
}

export interface ScriptScene {
  blocks: VisibleBlock[];
  /** The narration lines, to find the scene in a caption file. */
  say: string[];
}

export interface ScriptVideo {
  id: string;
  title: string | null;
  scenes: ScriptScene[];
}

export interface ScriptData {
  courses: ScriptCourse[];
  videos: ScriptVideo[];
  /** Other data with text, per assignment, in source order. */
  loose: Array<{ name: string; blocks: VisibleBlock[] }>;
}

const refOf = (o: Obj): string | null => (typeof o.id === 'string' || typeof o.id === 'number' ? String(o.id) : null);

function videoRefsOf(o: Obj): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (!VIDEO_REF_FIELDS.has(norm(k))) continue;
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
    else if (isObj(v) && (typeof v.id === 'string' || typeof v.key === 'string')) out.push(String(v.id ?? v.key));
  }
  return out;
}

/** The course shape in a value, or null: a list of modules with screens, or a bare list of screens. */
function courseOf(value: unknown, ctx: Ctx, screenNo: { n: number }): ScriptCourse | null {
  let root: Obj;
  let moduleList: Obj[] | null = null;
  let skip = new Set<string>();
  if (Array.isArray(value)) {
    const objs = value.filter(isObj);
    if (!objs.length || !objs.some((m) => listKey(m, SCREEN_LISTS))) return null;
    root = {};
    moduleList = objs;
  } else if (isObj(value)) {
    root = value;
    const mk = listKey(root, MODULE_LISTS);
    const mods = mk ? (root[mk] as unknown[]).filter(isObj) : [];
    if (mk && mods.some((m) => listKey(m, SCREEN_LISTS))) {
      moduleList = mods;
      skip = new Set([norm(mk)]);
    } else {
      const sk = listKey(root, SCREEN_LISTS);
      if (!sk) return null;
      moduleList = [{ [sk]: root[sk] }];
      skip = new Set([norm(sk)]);
      // A bare screen list: the root's own text is the course overview, there is no module.
    }
  } else return null;

  const resources: ScriptResource[] = [];
  for (const [k, v] of Object.entries(root)) {
    if (!RESOURCE_LISTS.has(norm(k)) || !Array.isArray(v)) continue;
    skip.add(norm(k));
    for (const r of v.filter(isObj)) {
      const file = ['file', 'href', 'url', 'src', 'path'].map((f) => r[f]).find((f): f is string => typeof f === 'string' && !!f.trim());
      const desc = ['desc', 'description', 'summary', 'text'].map((f) => r[f]).find((f): f is string => typeof f === 'string');
      if (file) resources.push({ title: titleOf(r), file: file.trim(), desc: desc ? cleanString(desc) || null : null });
    }
  }
  const title = titleOf(root);
  for (const t of TITLE_FIELDS) if (typeof root[t] === 'string') skip.add(t);
  const overview = objectBlocks(root, ctx, skip);

  const bare = !Array.isArray(value) && !listKey(root, MODULE_LISTS);
  const modules: ScriptModule[] = moduleList.map((m, mi) => {
    const sk = listKey(m, SCREEN_LISTS);
    const screens: ScriptScreen[] = [];
    for (const s of sk ? (m[sk] as unknown[]).filter(isObj) : []) {
      const index = ++screenNo.n;
      const role = screenQuizRole(s.type ?? s.kind);
      if (role === 'graded') {
        ctx.tally.gradedQuestions += countQuestions(s);
        if (!countQuestions(s) && hasText(s)) gradedScreens.add(ctx);
        continue;
      }
      const st = titleOf(s);
      const sSkip = new Set(TITLE_FIELDS.filter((t) => typeof s[t] === 'string' && cleanString(s[t] as string) === st).slice(0, 1));
      let blocks: VisibleBlock[];
      if (role === 'practice') {
        ctx.tally.practice++;
        blocks = objectBlocks(setupOnly(s), ctx, sSkip);
      } else blocks = objectBlocks(s, ctx, sSkip);
      screens.push({ index, title: st, blocks, videoRefs: videoRefsOf(s), ref: refOf(s) });
    }
    const mt = titleOf(m);
    const mSkip = new Set([...(sk ? [norm(sk)] : []), ...TITLE_FIELDS.filter((t) => typeof m[t] === 'string' && cleanString(m[t] as string) === mt).slice(0, 1)]);
    const blocks = bare ? [] : objectBlocks(m, ctx, mSkip);
    const named = screens.map((s) => s.title).filter((t): t is string => !!t);
    if (!bare && named.length) blocks.push({ text: `Screens in this module:\n${named.map((t) => `- ${t}`).join('\n')}`, kind: 'list' });
    return { index: mi + 1, real: !bare, title: mt, blocks, screens, ref: refOf(m) };
  });
  return { title, overview, modules, resources };
}

/** Graded screens without countable questions (doorways to a test kept elsewhere), per run. */
const gradedScreens = new WeakSet<Ctx>();

/** Video scripts in a value: `{ id: { title, scenes:[…] } }`, `[{ id, scenes }]` or one `{ title, scenes }`. */
function videosOf(name: string, value: unknown, ctx: Ctx): ScriptVideo[] | null {
  const isVideo = (v: unknown): v is Obj => isObj(v) && !!listKey(v, SCENE_LISTS);
  const read = (id: string, v: Obj): ScriptVideo => {
    const sk = listKey(v, SCENE_LISTS)!;
    const scenes = (v[sk] as unknown[]).filter(isObj).map((s) => {
      const sayKey = Object.keys(s).find((k) => NARRATION_FIELDS.has(norm(k)));
      const raw = sayKey ? s[sayKey] : null;
      const say = (Array.isArray(raw) ? raw : [raw]).filter((x): x is string => typeof x === 'string').map(cleanString).filter(Boolean);
      return { blocks: objectBlocks(s, ctx), say };
    }).filter((s) => s.blocks.length);
    return { id, title: titleOf(v), scenes };
  };
  if (isVideo(value)) return [read(String(value.id ?? name), value)];
  if (Array.isArray(value)) {
    const vids = value.filter(isVideo);
    return vids.length && vids.length >= value.length / 2 ? vids.map((v, i) => read(String(v.id ?? v.key ?? i + 1), v)) : null;
  }
  if (isObj(value)) {
    const entries = Object.entries(value).filter(([, v]) => isVideo(v));
    return entries.length && entries.length >= Object.keys(value).length / 2 ? entries.map(([id, v]) => read(id, v as Obj)) : null;
  }
  return null;
}

/** Every assignment's data → courses, video scripts and loose text; graded tests dropped and counted. */
export function readScriptValues(assignments: Array<{ name: string; value: unknown }>, tally: QuizTally): ScriptData {
  const ctx: Ctx = { tally };
  const out: ScriptData = { courses: [], videos: [], loose: [] };
  const screenNo = { n: 0 };
  const seenVideo = new Set<string>();
  for (const { name, value } of assignments) {
    if (!value || typeof value !== 'object') continue;
    if (isGradedDataName(name)) {
      if (hasText(value)) countGraded(value, ctx);
      continue;
    }
    const videos = videosOf(name, value, ctx);
    if (videos) {
      for (const v of videos) {
        if (seenVideo.has(v.id) || !v.scenes.length) continue;
        seenVideo.add(v.id);
        out.videos.push(v);
      }
      continue;
    }
    const course = courseOf(value, ctx, screenNo);
    if (course) {
      out.courses.push(course);
      continue;
    }
    const blocks = isObj(value) ? objectBlocks(value, ctx) : (() => {
      const lines = listLines(value as unknown[], false, ctx, 1);
      return lines.length ? [{ text: lines.map((l) => (l.startsWith('  ') ? `  ${l}` : `- ${l}`)).join('\n'), kind: 'list' as const }] : [];
    })();
    const chars = blocks.reduce((n, b) => n + b.text.length, 0);
    if (chars >= 40) out.loose.push({ name, blocks });
  }
  if (gradedScreens.has(ctx) && !tally.gradedTests && !tally.gradedQuestions) tally.gradedTests++;
  return out;
}
