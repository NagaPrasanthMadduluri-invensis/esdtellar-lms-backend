/**
 * Articulate Rise 360 (v2 docs/ai-tutor/08 "Per tool"). Pure apart from the
 * budgeted file reads; no package code runs.
 *
 * The course is one JSON document, shipped base64 (or plain) as a string
 * argument of `__jsonp(…)` (runtime-data.js), `__resolveJsonp(…)` (und.js)
 * or `window.courseData = deserialize("…")` (scormcontent/index.html). It is
 * found by name, scanned as a string literal, decoded, parsed.
 *
 * One lesson = one unit ("Lesson 3: Data privacy"), numbered as the course
 * menu shows them (section dividers are not lessons). Blocks are read in
 * array order by family: text, list, quote, image (caption + alt), interactive
 * (accordion, tabs, process, flashcards, labelled graphic …), chart,
 * multimedia captions. Block text is HTML and is read as visible text.
 *
 * Quarantine first: `knowledgeCheck` blocks and any block holding an answer
 * key (`correct`, `matchTitle`, feedback …) are dropped whole and counted per
 * question; quiz lessons are dropped whole, one count per question. Every
 * `feedback` field is skipped, even outside a quiz (doc 08 v1 rule).
 */
import { snippetText, type VisibleBlock } from '../html-visible';
import { decodeDataString, findCalls } from '../js-literal';
import { riseDataCandidates } from '../detect';
import { holdsAnswerKey, isQuizTitle } from '../scorm-quarantine';
import type { ReaderContext, ReaderOutput, ScormUnit } from '../scorm.types';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

/** Fields that carry learner-visible text, in the order they are read within an object. */
const TEXT_KEYS = ['heading', 'title', 'subtitle', 'label', 'paragraph', 'description', 'text', 'quote', 'caption', 'alttext', 'alt', 'attribution', 'transcript'];
/** Never read (URLs, ids, layout, and teaching feedback that sits beside quiz data). */
const SKIP_KEYS = /^(?:id|key|type|family|variant|settings|style|media|url|src|href|icon|color|colour|feedback.*|.*feedback|answers?|correct.*|score|points|duration|width|height|crop|position|x|y)$/i;

/** The decoded course from the first data file that has one. */
export function findRiseCourse(texts: string[]): Obj | null {
  for (const js of texts) {
    for (const name of ['__jsonp', '__resolveJsonp', 'deserialize']) {
      for (const args of findCalls(js, name)) {
        const strings = args.filter((a): a is string => typeof a === 'string').sort((a, b) => b.length - a.length);
        for (const s of strings) {
          const v = decodeDataString(s);
          const course = isObj(v) ? (isObj(v.course) ? v.course : v) : null;
          if (course && Array.isArray(course.lessons)) return course;
        }
      }
    }
  }
  return null;
}

/** Visible text of one block (or nested item), in field order. */
function blockText(block: Obj, depth = 0): string[] {
  if (depth > 12) return [];
  const out: string[] = [];
  const keys = Object.keys(block);
  const lower = new Map(keys.map((k) => [k.toLowerCase(), k]));
  for (const want of TEXT_KEYS) {
    const k = lower.get(want);
    if (!k) continue;
    const v = block[k];
    const t = typeof v === 'string' ? snippetText(v) : '';
    if (t) out.push(want === 'alttext' || want === 'alt' ? `[Image: ${t}]` : t);
  }
  for (const k of keys) {
    if (SKIP_KEYS.test(k) || TEXT_KEYS.includes(k.toLowerCase())) continue;
    const v = block[k];
    if (Array.isArray(v)) for (const x of v.filter(isObj)) out.push(...blockText(x, depth + 1));
    else if (isObj(v)) out.push(...blockText(v, depth + 1));
  }
  // Images keep their alt text even though `media` is skipped.
  const media = isObj(block.media) ? block.media : null;
  const image = media && isObj(media.image) ? media.image : null;
  const alt = image ? str(image.altText) ?? str(image.alt) : null;
  if (alt) out.push(`[Image: ${snippetText(alt)}]`);
  return out;
}

function isQuestionBlock(b: Obj): boolean {
  const kind = `${String(b.family ?? '')} ${String(b.type ?? '')} ${String(b.variant ?? '')}`;
  return /knowledge\s*check|knowledgecheck|quiz|question/i.test(kind) || holdsAnswerKey(b);
}

const questionCount = (b: Obj) => Math.max(1, arr(b.items).length || arr(b.questions).length);

export async function readRise(ctx: ReaderContext): Promise<ReaderOutput> {
  const { files, sco, tally } = ctx;
  const texts: string[] = [];
  for (const path of riseDataCandidates(files.files)) {
    const t = await files.text(path, 'data');
    if (t) texts.push(t);
  }
  const course = findRiseCourse(texts);
  if (!course) return { found: false, units: [], partialReasons: [] };

  const units: ScormUnit[] = [];
  let n = 0;
  for (const lesson of arr(course.lessons)) {
    const type = String(lesson.type ?? '').toLowerCase();
    if (type === 'section') continue; // a menu divider, not a lesson
    n++;
    const title = str(lesson.title)?.trim() ?? null;
    if (type === 'quiz' || Array.isArray(lesson.questions) || (isQuizTitle(title) && holdsAnswerKey(lesson))) {
      tally.questions += Math.max(1, arr(lesson.questions).length || arr(lesson.items).length);
      continue;
    }
    const blocks: VisibleBlock[] = [];
    for (const b of arr(lesson.items)) {
      if (isQuestionBlock(b)) {
        tally.questions += questionCount(b);
        continue;
      }
      const family = String(b.family ?? b.type ?? '').toLowerCase();
      const lines = blockText(b);
      if (!lines.length) continue;
      if (family === 'list') blocks.push({ text: lines.map((l) => `- ${l.replace(/\n+/g, ' ')}`).join('\n'), kind: 'list' });
      else for (const text of lines) blocks.push({ text, kind: 'paragraph' });
    }
    const desc = str(lesson.description) ? snippetText(str(lesson.description)) : '';
    if (desc) blocks.unshift({ text: desc, kind: 'paragraph' });
    units.push({
      scoId: sco.scoId, scoTitle: sco.title, kind: 'lesson', index: n, title,
      toolRef: str(lesson.id), blocks,
    });
  }
  return { found: true, units, partialReasons: [] };
}
