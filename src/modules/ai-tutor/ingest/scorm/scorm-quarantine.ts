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

/** Files never read: question*, quiz*, assessment*, test*, exam*, answer* (by base name). */
export function isQuizFileName(path: string): boolean {
  const base = path.split('/').pop() ?? path;
  return /^(?:questions?|quiz(?:zes)?|assessments?|tests?|exams?|answers?)(?:[^a-z]|$)/i.test(base);
}

/** SCO / unit titles that name a quiz. */
export function isQuizTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  return /\b(?:quiz(?:zes)?|tests?|exams?|assessments?|knowledge\s*checks?|post[\s-]?tests?|pre[\s-]?tests?|final\s+check|check\s+your\s+(?:knowledge|understanding))\b/i.test(title);
}

/** class / id values that mark quiz markup in a page. */
export function isQuizMarker(value: string | null | undefined): boolean {
  return !!value && /quiz|question|assessment|answer|feedback/i.test(value);
}

/** What was left out, for the count and the plain reason. */
export class QuizTally {
  /** Questions the reader recognised as questions (Storyline question slide, Rise knowledge check, H5P MultiChoice, ...). */
  questions = 0;
  /** Other quiz parts dropped whole: quiz SCOs, quiz pages, forms, results slides. */
  parts = 0;

  get total(): number {
    return this.questions + this.parts;
  }

  /** "Left out 10 quiz questions." / "... and 2 other quiz parts (...)". Null when nothing. */
  reason(): string | null {
    const q = this.questions;
    const p = this.parts;
    if (!q && !p) return null;
    const qs = q ? `${q} quiz ${q === 1 ? 'question' : 'questions'}` : '';
    const ps = p ? `${p} ${q ? 'other ' : ''}quiz ${p === 1 ? 'part' : 'parts'} (quiz pages, forms or results slides)` : '';
    return `Left out ${[qs, ps].filter(Boolean).join(' and ')}.`;
  }
}
