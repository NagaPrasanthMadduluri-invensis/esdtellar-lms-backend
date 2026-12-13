/**
 * Broad questions ("summarise this lesson", "what did I learn in this
 * course?") share no keywords with the content, so keyword search finds
 * nothing for them (production, 2026-12-13). This file holds the pure parts:
 * a small deterministic classifier (no model call) and the chunk sampling
 * that replaces search for those questions. See docs-notes/TUTOR-NOTES.md.
 */

export type BroadScope = 'lesson' | 'course';

export interface BroadQuestion {
  scope: BroadScope;
  /** The learner asks what THEY learned: the recap may be scoped to their completed lessons. */
  personal: boolean;
}

/* ── classifier ── */

/** Collapse doubled letters ("leaarned" → "learned", "summary" → "sumary"). */
function collapse(word: string): string {
  return word.replace(/(.)\1+/g, '$1');
}

/** Optimal-string-alignment distance (one swap counts as one edit), capped. */
export function editDistance(a: string, b: string, cap = 2): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/**
 * Canonical words the patterns below are written in, with their spellings.
 * Only these are matched with typo tolerance (one edit, words of 6+ letters
 * after collapsing doubles), so a typo in a topic word never makes a question
 * look broad.
 */
const VOCAB: Record<string, string[]> = {
  summary: ['summary', 'summaries', 'summery', 'summarise', 'summarize', 'summarised', 'summarized', 'summarising', 'summarizing', 'tldr', 'rundown', 'gist', 'synopsis'],
  recap: ['recap', 'recaps', 'introduction', 'intro', 'introductory', 'basics', 'recapitulate', 'revise', 'revision', 'review', 'refresher', 'overview', 'outline', 'brief', 'briefly', 'nutshell'],
  learned: ['learned', 'learnt', 'learnd', 'lerned', 'lernt', 'studied', 'covered', 'taught', 'done', 'read', 'watched', 'completed', 'finished'],
  learn: ['learn', 'lern', 'study', 'teach', 'teaches', 'cover', 'covers', 'contain', 'contains', 'include', 'includes', 'discuss', 'discusses'],
  key: ['key', 'main', 'important', 'core', 'major', 'big', 'essential', 'top', 'central'],
  points: ['point', 'points', 'idea', 'ideas', 'takeaway', 'takeaways', 'highlights', 'highlight', 'lessons', 'concepts', 'concept', 'topics', 'topic', 'themes', 'theme', 'things', 'learnings', 'messages', 'message', 'parts', 'notes'],
  about: ['about', 'abt', 'regarding'],
  explain: ['explain', 'explains', 'describe', 'walk', 'break'],
  course: ['course', 'courses', 'module', 'modules', 'program', 'programme', 'training', 'curriculum', 'everything', 'whole', 'entire', 'far', 'overall'],
  lesson: ['lesson', 'video', 'clip', 'recording', 'part', 'chapter', 'section', 'unit', 'session', 'document', 'pdf', 'article', 'reading', 'presentation', 'deck', 'package', 'material', 'content'],
  me: ['i', 'me', 'my', 'we', 'us', 'our', 'ive', 'im', 'id'],
  what: ['what', 'whats', 'wat', 'wht', 'which'],
};

/** Words that carry no topic: a broad question has nothing but these, intent words and scope words. */
const FILLER = new Set(
  ('a an the this that these those it its is are was were be been being am do does did have has had having can could would ' +
    'will shall should may might must you your yours u ur please pls plz kindly now so just again also then here there to of ' +
    'in on at for from with by as and or but up over through into out tell give show list say says said share provide make let ' +
    'know want need like get go going quick quickly short shortly small simple simply plain terms words bullet bullets sentence ' +
    'sentences line lines few some all any every each much many more most till until yet already today hi hello hey thanks thank ' +
    'okay ok ya yes sir madam how far gone went been basically really actually exactly overall total totally entire whole ' +
    'everything anything something stuff sofar till date one two three four five six seven what whats which mean means ' +
    'did does about cover covers covered learn learned learnt learning lesson lessons summary summarise summarize recap understand ' +
    'understood remember recall go over through thing things done read watch watched hear heard see seen')
    .split(/\s+/),
);

/** Real words one edit away from a vocabulary word: never read as a typo of it. */
const NOT_TYPOS = new Set(['learner', 'learners', 'leaner', 'coarse', 'courier', 'courts', 'points', 'pointer', 'review', 'lessen', 'leson', 'covet', 'coverage', 'recover', 'idea', 'ideal', 'ideals', 'clips', 'parts', 'party']);

/** The canonical word for a token, or the token itself. */
export function canonicalWord(token: string): string {
  const t = collapse(token);
  for (const [canon, spellings] of Object.entries(VOCAB)) {
    if (spellings.some((s) => collapse(s) === t)) return canon;
  }
  if (t.length >= 5 && !NOT_TYPOS.has(token)) {
    for (const [canon, spellings] of Object.entries(VOCAB)) {
      if (spellings.some((s) => s.length >= 6 && editDistance(collapse(s), t, 1) <= 1)) return canon;
    }
  }
  return token;
}

const INTENT = new Set(['summary', 'recap', 'learned', 'learn', 'key', 'points', 'about', 'explain']);

/**
 * Is this an overview / summary / recap question, and of what? Deterministic,
 * English only. A question is broad only when, besides intent and scope
 * words, it names no topic: "summarise the escalation steps" is a normal
 * question (keyword search handles it), "summarise this" is broad.
 */
export function classifyBroadQuestion(text: string): BroadQuestion | null {
  const raw = text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '');
  if (raw.length > 300) return null;
  const tokens = raw
    .replace(/\btl\s*;?\s*dr\b/g, 'tldr')
    .replace(/\bsum(med)? (it |this |that |everything )?up\b/g, 'summary')
    .match(/[a-z0-9]+/g) ?? [];
  if (!tokens.length || tokens.length > 30) return null;
  const words = tokens.map(canonicalWord);
  const has = (w: string) => words.includes(w);
  const phrase = words.join(' ');

  // Anything that is not intent, scope or filler is a topic.
  const topics = words.filter((w, i) =>
    !INTENT.has(w) && !['course', 'lesson', 'me', 'what'].includes(w) && !FILLER.has(w) && !FILLER.has(tokens[i]) && !/^\d+$/.test(w) && w.length > 2);
  if (topics.length) return null;

  const personalLearned =
    has('me') && (has('learned') || /\b(did|have|had|has)\b.*\blearn(ed)?\b/.test(phrase));
  const intent =
    has('summary') || has('recap') ||
    (has('key') && has('points')) ||
    /\b(take ?aways?|highlights)\b/.test(raw) ||
    /\bsum(med)? (it |this |that )?up\b/.test(raw) || /\bwrap (it )?up\b/.test(raw) ||
    (has('what') && (has('about') || has('learn') || has('learned') || has('points'))) ||
    (has('explain') && (has('lesson') || has('course'))) ||
    personalLearned ||
    // "what is this course?", "what's this video"
    (has('what') && (has('course') || has('lesson')) && words.length <= 5);
  if (!intent) return null;

  const course = has('course') || /\bso ?far\b/.test(raw) || /\ball (the )?lessons\b/.test(raw);
  const lessonNamed = words.some((w, i) => w === 'lesson' && tokens[i] !== 'lessons');
  // "What did I learn?" with no scope is about the course so far.
  const scope: BroadScope = course ? 'course' : lessonNamed ? 'lesson' : personalLearned ? 'course' : 'lesson';
  return { scope, personal: personalLearned };
}

/* ── chunk selection ── */

/** A chunk's place and size, without its text (course-wide sampling reads these first). */
export interface ChunkMeta {
  id: number;
  lesson_id: number | null;
  source_id: number;
  heading: string | null;
  section: string | null;
  tokens: number;
}

/** Does the chunk start a section (first chunk of a source, or a new heading / section)? */
function sectionStarts(rows: ChunkMeta[]): boolean[] {
  return rows.map((r, i) => {
    const prev = rows[i - 1];
    if (!prev || prev.source_id !== r.source_id) return true;
    const key = (x: ChunkMeta) => x.section ?? x.heading ?? null;
    return key(r) !== null && key(r) !== key(prev);
  });
}

/**
 * Up to `max` chunks spread evenly over the whole of `rows` (in document
 * order): the rows are cut into `max` equal stretches and each stretch gives
 * its first section start (a heading), else its first chunk. Returned in
 * document order.
 */
export function sampleEvenly(rows: ChunkMeta[], max: number): ChunkMeta[] {
  if (max <= 0 || !rows.length) return [];
  if (rows.length <= max) return [...rows];
  const starts = sectionStarts(rows);
  const out: ChunkMeta[] = [];
  for (let b = 0; b < max; b++) {
    const from = Math.floor((b * rows.length) / max);
    const to = Math.floor(((b + 1) * rows.length) / max);
    let pick = from;
    for (let i = from; i < to; i++) {
      if (starts[i]) { pick = i; break; }
    }
    out.push(rows[pick]);
  }
  return out;
}

/**
 * Course-wide sampling: `lessons` in course order, each with its chunks in
 * document order. Every lesson gets an even share of `max` (at least one);
 * when there are more lessons than slots, lessons are themselves sampled
 * evenly. Returned in course order.
 */
export function sampleAcrossLessons(lessons: { lessonId: number; chunks: ChunkMeta[] }[], max: number): ChunkMeta[] {
  const readable = lessons.filter((l) => l.chunks.length > 0);
  if (!readable.length || max <= 0) return [];
  if (readable.length >= max) {
    return Array.from({ length: max }, (_, b) => readable[Math.floor((b * readable.length) / max)].chunks[0]);
  }
  // Fair shares: hand out slots one at a time, round-robin over lessons that still have chunks.
  const share = new Map<number, number>(readable.map((l) => [l.lessonId, 0]));
  let left = max;
  while (left > 0) {
    let gave = false;
    for (const l of readable) {
      if (left > 0 && share.get(l.lessonId)! < l.chunks.length) {
        share.set(l.lessonId, share.get(l.lessonId)! + 1);
        left--;
        gave = true;
      }
    }
    if (!gave) break;
  }
  return readable.flatMap((l) => sampleEvenly(l.chunks, share.get(l.lessonId)!));
}

/**
 * The token allowance each picked chunk may use so `count` chunks fit
 * `budget`; a chunk longer than that is trimmed (never padded).
 */
export function perChunkTokens(count: number, budget: number, ceiling = 600): number {
  if (count <= 0) return 0;
  return Math.max(60, Math.min(ceiling, Math.floor(budget / count)));
}

/** Cut text to about `tokens` tokens (4 characters each) at a sentence or word end, marking the cut. */
export function trimToTokens(text: string, tokens: number): string {
  const max = tokens * 4;
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  const end = sentence > max * 0.5 ? sentence + 1 : Math.max(cut.lastIndexOf(' '), Math.floor(max * 0.8));
  return `${cut.slice(0, end).trimEnd()} …`;
}

/* ── wider fallback search ── */

const QUERY_STOP = new Set(
  ('what whats which when where who whom whose why how is are was were be been am do does did have has had can could would ' +
    'will should may might must the a an this that these those it its of in on at for from with by as and or but not no ' +
    'to me my i we you your our please tell give show explain about there here then than so just also any some all more ' +
    'very much many get got make know want need like mean means say said')
    .split(/\s+/),
);

/**
 * The wider keyword pass for a question that matched nothing: the content
 * words OR-ed, plus a 5-letter prefix match (`escal:*`) for longer words so
 * "escalating" finds "escalation". Only [a-z0-9] survive, so nothing the
 * learner types reaches tsquery syntax. Empty when the question has no
 * content words.
 */
export function widerQueryTerms(text: string): string {
  const words = [...new Set((text.toLowerCase().normalize('NFKD').match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !QUERY_STOP.has(w)))].slice(0, 16);
  const terms = new Set<string>();
  for (const w of words) {
    terms.add(w);
    if (w.length >= 6 && !/^\d+$/.test(w)) terms.add(`${w.slice(0, 5)}:*`);
  }
  return [...terms].join(' | ');
}
