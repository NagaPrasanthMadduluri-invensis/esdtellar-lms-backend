/**
 * The SCORM answer-key quarantine (v2 docs/ai-tutor/08 "Quarantine rules", on
 * top of 02 §9 / 04). Pure. Applied to the STRUCTURED data — a Storyline
 * slide, a Rise block, an H5P element, an HTML element — before any text is
 * flattened, so a question is dropped whole (stem, options, feedback,
 * scoring) and counted once. When in doubt, drop.
 */

/** Keys whose presence marks an object as quiz data (compared lower-case, without _ or -). */
const ANSWER_KEYS = new Set([
  'correct', 'iscorrect', 'correctanswer', 'correctanswers', 'correctresponse', 'correctresponses',
  'correctresponsepattern', 'correctresponsespattern', 'correctresponsepatterns', 'correctresponsespatterns',
  'answerkey', 'feedbackcorrect', 'feedbackincorrect', 'chosenfeedback', 'notchosenfeedback',
  'tipsandfeedback', 'matchtitle', 'cmiinteractions', 'interactions',
]);
/** Scoring keys: quiz data only when they sit next to answers/choices. */
const SCORE_KEYS = new Set(['score', 'points', 'scoring', 'maxscore', 'passingscore']);
const CHOICE_KEYS = new Set(['answers', 'choices', 'options', 'alternatives', 'distractors']);

const norm = (k: string) => k.toLowerCase().replace(/[_\-.\s]/g, '');

/** True when this object ITSELF (not its children) carries an answer key. */
export function isAnswerKeyObject(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj as Record<string, unknown>).map(norm);
  if (keys.some((k) => ANSWER_KEYS.has(k))) return true;
  const status = (obj as Record<string, unknown>).status;
  if (typeof status === 'string' && /^(?:correct|incorrect)$/i.test(status)) return true;
  return keys.some((k) => SCORE_KEYS.has(k)) && keys.some((k) => CHOICE_KEYS.has(k));
}

/** True when the value, or anything nested in it, carries an answer key. */
export function holdsAnswerKey(value: unknown, depth = 0): boolean {
  if (depth > 60 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => holdsAnswerKey(v, depth + 1));
  if (isAnswerKeyObject(value)) return true;
  return Object.values(value as Record<string, unknown>).some((v) => holdsAnswerKey(v, depth + 1));
}

/**
 * Files never read: question*, quiz*, assessment*, test*, exam*, answer* (by
 * base name). quiz / question / assessment / answer also match glued to
 * another word ("assessmenttemplate.html" in the Tin Can golf example);
 * test / exam only as a word ("testimonials.html", "example.html" are content).
 */
export function isQuizFileName(path: string): boolean {
  const base = path.split('/').pop() ?? path;
  return /^(?:question|quiz|assessment|answer)/i.test(base) || /^(?:tests?|exams?)(?:[^a-z]|$)/i.test(base);
}

/** SCO / unit titles that name a quiz. */
export function isQuizTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  return /\b(?:quiz(?:zes)?|tests?|exams?|assessments?|knowledge\s*checks?|post[\s-]?tests?|pre[\s-]?tests?|final\s+check|check\s+your\s+(?:knowledge|understanding))\b/i.test(title);
}

/**
 * A title that names ONLY a quiz ("Assessment", "Final quiz", "Knowledge
 * check 2", "Post-test"), for slides and lessons inside a tool's course. A
 * title that merely mentions the word is content: "Phases of the Micro
 * Assessment" and "Transparency Assessments" are lessons about assessments
 * (seen in published Storyline courses).
 */
export function isQuizOnlyTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  const t = title.replace(/<[^>]*>/g, ' ').replace(/[\s:.\-–—#()]+/g, ' ').trim();
  return /^(?:(?:final|module|lesson|unit|course|end of (?:course|module|lesson))(?:\s+\d+)?\s+)?(?:quiz(?:zes)?|tests?|exams?|assessments?|knowledge\s*checks?|post\s?tests?|pre\s?tests?|final\s+check|check\s+your\s+(?:knowledge|understanding))(?:\s+(?:\d+|[ivx]+|questions?))?$/i.test(t);
}

/** class / id values that mark quiz markup in a page. */
export function isQuizMarker(value: string | null | undefined): boolean {
  return !!value && /quiz|question|assessment|answer|feedback/i.test(value);
}

/* ── Script-data courses (custom / AI-generated players, `window.COURSE = {…}`) ── */

/** Screen / activity types whose data is a graded test: dropped whole. */
const GRADED_TYPES = new Set(['assessment', 'quiz', 'exam', 'test', 'finalquiz', 'finalassessment', 'finalexam', 'finaltest', 'posttest', 'graded', 'certification']);
/**
 * Practice types whose answers live in the screen's own fields (options,
 * buckets, pairs, order): only the question or scenario setup is kept.
 */
const PRACTICE_TYPES = new Set([
  'mcq', 'multi', 'multiple', 'multiplechoice', 'multiselect', 'mcqmulti', 'single', 'singlechoice', 'sjt', 'sort', 'sorting', 'match',
  'matching', 'sequence', 'sequencing', 'order', 'ordering', 'truefalse', 'tf', 'dragdrop', 'draganddrop', 'fillblank',
  'fillintheblank', 'blanks', 'hotspot', 'knowledgecheck', 'check', 'poll', 'categorize', 'categorise', 'spot', 'spottheissue',
]);
/** Branching practice: setup and outcomes kept, choices and their flags / feedback dropped. */
const SCENARIO_TYPES = new Set(['scenario', 'branching', 'branch', 'dialogue', 'dialog', 'roleplay', 'conversation', 'simulation']);

/** What a typed screen / activity is, for the quarantine. */
export function screenQuizRole(type: unknown): 'graded' | 'practice' | 'scenario' | null {
  if (typeof type !== 'string') return null;
  const t = norm(type);
  if (GRADED_TYPES.has(t)) return 'graded';
  if (PRACTICE_TYPES.has(t)) return 'practice';
  if (SCENARIO_TYPES.has(t)) return 'scenario';
  return null;
}

/**
 * A data variable that holds a graded test (`ASSESSMENT`, `finalQuiz`,
 * `EXAM_QUESTIONS`, `postTest`): dropped whole. Words are split at camelCase
 * and `_` so `CONTEST` or `latest` are not tests.
 */
export function isGradedDataName(name: string): boolean {
  const words = name.split('.').pop()!.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return words.some((w) => /^(?:assessments?|quiz(?:zes)?|exams?|tests?|posttests?|pretests?|certification)$/.test(w));
}

/**
 * Fields that carry a practice answer: flags, keys, scores, feedback (compared
 * like ANSWER_KEYS). `s` / `score` / `points` / `weight` only count when they
 * hold a number or a flag (a scenario's `s` score).
 */
const PRACTICE_ANSWER_FIELDS = new Set([
  ...ANSWER_KEYS, 'correctindex', 'correctindexes', 'correctorder', 'correctoption', 'correctoptions', 'correctchoice',
  'correctmatch', 'correctbucket', 'answer', 'answerindex', 'answers', 'fb', 'feedback', 'feedbacks', 'solution', 'solutions',
  'right', 'wrong', 'isright', 'iswrong', 'best', 'isbest', 'ideal', 'rightanswer', 'expected', 'bucket', 'match', 'pair',
]);
const NUMERIC_SCORE_FIELDS = new Set(['s', 'score', 'scores', 'points', 'weight']);
/** Arrays of options a learner picks from (their flags / pairing are the answer). */
export const CHOICE_FIELDS = new Set([
  'options', 'choices', 'answers', 'alternatives', 'distractors', 'buckets', 'responses', 'pairs', 'correctorder', 'targets', 'zones',
]);
/** What a practice question may keep: its question and scenario setup. */
export const SETUP_FIELDS = new Set([
  'title', 'heading', 'headline', 'sub', 'subtitle', 'lead', 'intro', 'introduction', 'instructions', 'instruction', 'prompt', 'q',
  'question', 'stem', 'scenario', 'situation', 'context', 'setup', 'body', 'description', 'desc', 'brief', 'case',
]);

/** True for a field that holds a practice answer (see PRACTICE_ANSWER_FIELDS). */
export function isPracticeAnswerField(key: string, value: unknown): boolean {
  const k = norm(key);
  if (NUMERIC_SCORE_FIELDS.has(k)) return typeof value === 'number' || typeof value === 'boolean';
  return PRACTICE_ANSWER_FIELDS.has(k);
}

/** An object that carries a practice answer itself (a flagged choice, a question with its key or feedback). */
export function isPracticeAnswerObject(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (isAnswerKeyObject(obj)) return true;
  return Object.entries(obj as Record<string, unknown>).some(([k, v]) => isPracticeAnswerField(k, v));
}

/** What was left out, for the count and the plain reason. */
export class QuizTally {
  /** Questions the reader recognised as questions (Storyline question slide, Rise knowledge check, H5P MultiChoice, ...). */
  questions = 0;
  /** Other quiz parts dropped whole: quiz SCOs, quiz pages, forms, results slides. */
  parts = 0;
  /** Questions of a graded test kept as script data (`ASSESSMENT`, screens of type assessment). */
  gradedQuestions = 0;
  /** Graded tests found in script data (their questions may be uncountable). */
  gradedTests = 0;
  /** Practice items whose answers were dropped (options, flags, feedback, scores). */
  practice = 0;
  private readonly files = new Set<string>();

  /**
   * A quiz page / file left out: counted once however many SCOs list it, as
   * its questions when they are known, else as one quiz part.
   */
  quizFile(path: string, questions = 0): void {
    if (this.files.has(path)) return;
    this.files.add(path);
    if (questions > 0) this.questions += questions;
    else this.parts++;
  }

  get total(): number {
    return this.questions + this.parts + Math.max(this.gradedQuestions, this.gradedTests) + this.practice;
  }

  /** "Left out 10 quiz questions." / "... and 2 other quiz parts (...)". Null when nothing. */
  reason(): string | null {
    const q = this.questions;
    const p = this.parts;
    const g = this.gradedQuestions;
    if (!q && !p && !g && !this.gradedTests && !this.practice) return null;
    const qs = q ? `${q} quiz ${q === 1 ? 'question' : 'questions'}` : '';
    const ps = p ? `${p} ${q ? 'other ' : ''}quiz ${p === 1 ? 'part' : 'parts'} (quiz pages, forms or results slides)` : '';
    const gs = g || this.gradedTests
      ? `the final ${this.gradedTests > 1 ? 'assessments' : 'assessment'}${g ? ` (${g} ${g === 1 ? 'question' : 'questions'})` : ''}`
      : '';
    const items = [gs, qs, ps, this.practice ? 'practice answers' : ''].filter(Boolean);
    const list = items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0];
    return `Left out ${list}.`;
  }
}
