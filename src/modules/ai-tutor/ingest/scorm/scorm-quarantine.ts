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

/** What was left out, for the count and the plain reason. */
export class QuizTally {
  /** Questions the reader recognised as questions (Storyline question slide, Rise knowledge check, H5P MultiChoice, ...). */
  questions = 0;
  /** Other quiz parts dropped whole: quiz SCOs, quiz pages, forms, results slides. */
  parts = 0;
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
