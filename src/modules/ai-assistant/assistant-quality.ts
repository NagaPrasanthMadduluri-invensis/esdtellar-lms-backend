/**
 * Course quality review (v2 docs/ai-tutor/06 §4): a fixed rubric computed by
 * the server. Pure functions so every threshold is unit-tested; the runner
 * feeds them from the existing services and the tutor index.
 */
import type { AreaStatus } from './assistant-blocks';
import { K_ANONYMITY } from './assistant-guards';

export const STATUS_LABEL: Record<AreaStatus, string> = {
  good: 'Good',
  needs_a_look: 'Needs a look',
  fix_first: 'Fix first',
};

export interface Finding {
  area: 'outcomes' | 'assessments' | 'content';
  severity: 'fix_first' | 'needs_a_look';
  text: string;
  /** The lesson to open (internal id), when the finding is about one. */
  lessonId?: number | null;
}

export interface AreaResult {
  key: Finding['area'];
  label: string;
  status: AreaStatus | null;
  evidence: string[];
}

const worst = (findings: Finding[]): AreaStatus =>
  findings.some((f) => f.severity === 'fix_first') ? 'fix_first' : findings.length ? 'needs_a_look' : 'good';

/* ── outcomes ── */

export interface OutcomeInput {
  enrolled: number;
  completed: number;
  medianDays: number | null;
  overdue: { withDue: number; overdue: number } | null;
  firstPass: { learners: number; firstPass: number } | null;
  rating: { avg: number; responses: number } | null;
  /** Learners who completed each lesson, in course order. */
  funnel: Array<{ lessonId: number; title: string; done: number }>;
}

export function outcomeFindings(o: OutcomeInput): { findings: Finding[]; evidence: string[]; checked: boolean; dropOff: { lessonId: number; title: string; points: number } | null } {
  const findings: Finding[] = [];
  const evidence: string[] = [];
  if (o.enrolled < K_ANONYMITY) return { findings, evidence, checked: false, dropOff: null };
  const rate = Math.round((o.completed / o.enrolled) * 100);
  evidence.push(`Completion ${rate}% of ${o.enrolled} enrolled`);
  if (rate < 30) findings.push({ area: 'outcomes', severity: 'fix_first', text: `Only ${rate}% of enrolled learners finish` });
  else if (rate < 60) findings.push({ area: 'outcomes', severity: 'needs_a_look', text: `${rate}% of enrolled learners finish` });
  if (o.medianDays !== null) evidence.push(`Median ${o.medianDays} days to complete`);

  // Drop-off: the largest fall between consecutive lessons, in points of enrolment.
  let dropOff: { lessonId: number; title: string; points: number } | null = null;
  for (let i = 1; i < o.funnel.length; i++) {
    const points = Math.round(((o.funnel[i - 1].done - o.funnel[i].done) / o.enrolled) * 100);
    if (points > 0 && (!dropOff || points > dropOff.points)) dropOff = { lessonId: o.funnel[i].lessonId, title: o.funnel[i].title, points };
  }
  if (dropOff && dropOff.points >= 20) {
    evidence.push(`Biggest drop: ${dropOff.points} points before "${dropOff.title}"`);
    findings.push({
      area: 'outcomes', severity: dropOff.points >= 40 ? 'fix_first' : 'needs_a_look', lessonId: dropOff.lessonId,
      text: `${dropOff.points}% of learners stop before "${dropOff.title}"`,
    });
  }
  if (o.overdue && o.overdue.withDue >= K_ANONYMITY) {
    const share = Math.round((o.overdue.overdue / o.overdue.withDue) * 100);
    evidence.push(`${share}% of assignments with a due date are overdue`);
    if (share >= 25) findings.push({ area: 'outcomes', severity: share >= 50 ? 'fix_first' : 'needs_a_look', text: `${share}% of assignments are overdue` });
  }
  if (o.firstPass && o.firstPass.learners >= K_ANONYMITY) {
    const pass = Math.round((o.firstPass.firstPass / o.firstPass.learners) * 100);
    evidence.push(`${pass}% pass the assessment first time`);
    if (pass < 50) findings.push({ area: 'outcomes', severity: pass < 30 ? 'fix_first' : 'needs_a_look', text: `Only ${pass}% pass the assessment first time` });
  }
  if (o.rating) {
    evidence.push(`Rated ${o.rating.avg} of 5 by ${o.rating.responses} learners`);
    if (o.rating.avg < 3.8) findings.push({ area: 'outcomes', severity: o.rating.avg < 3 ? 'fix_first' : 'needs_a_look', text: `Rated ${o.rating.avg} of 5` });
  }
  return { findings, evidence, checked: true, dropOff };
}

/* ── assessments ── */

export interface QuestionInput {
  questionId: number;
  text: string;
  answers: number;
  correct: number;
  options: number;
  unpicked: number;
  /** null when the course has no tutor index to compare with. */
  covered: boolean | null;
  lessonId: number | null;
}

export function questionFindings(questions: QuestionInput[], assessments: number): { findings: Finding[]; evidence: string[]; flagged: Array<QuestionInput & { issue: string }> } {
  const findings: Finding[] = [];
  const evidence: string[] = [];
  const flagged: Array<QuestionInput & { issue: string }> = [];
  if (!assessments) {
    findings.push({ area: 'assessments', severity: 'needs_a_look', text: 'The course has no assessment, so nobody checks what learners took in' });
    return { findings, evidence: ['No assessment'], flagged };
  }
  evidence.push(`${questions.length} question${questions.length === 1 ? '' : 's'} in ${assessments} assessment${assessments === 1 ? '' : 's'}`);
  let easy = 0;
  let hard = 0;
  let unpicked = 0;
  let uncovered = 0;
  for (const q of questions) {
    if (q.answers >= K_ANONYMITY) {
      const share = (q.correct / q.answers) * 100;
      if (share > 95) { easy++; flagged.push({ ...q, issue: 'too easy (over 95% correct)' }); }
      else if (share < 30) { hard++; flagged.push({ ...q, issue: 'too hard (under 30% correct)' }); }
      if (q.answers >= 10 && q.options > 2 && q.unpicked > 0) { unpicked++; flagged.push({ ...q, issue: `${q.unpicked} option${q.unpicked === 1 ? '' : 's'} nobody picks` }); }
    }
    if (q.covered === false) { uncovered++; flagged.push({ ...q, issue: 'no lesson seems to cover it' }); }
  }
  if (hard) findings.push({ area: 'assessments', severity: hard * 3 >= questions.length ? 'fix_first' : 'needs_a_look', text: `${hard} question${hard === 1 ? ' is' : 's are'} answered correctly by under 30%` });
  if (uncovered) findings.push({ area: 'assessments', severity: uncovered * 3 >= questions.length ? 'fix_first' : 'needs_a_look', text: `${uncovered} question${uncovered === 1 ? ' asks' : 's ask'} about something no lesson seems to cover` });
  if (easy) findings.push({ area: 'assessments', severity: 'needs_a_look', text: `${easy} question${easy === 1 ? ' is' : 's are'} answered correctly by over 95%` });
  if (unpicked) findings.push({ area: 'assessments', severity: 'needs_a_look', text: `${unpicked} question${unpicked === 1 ? ' has' : 's have'} options nobody picks` });
  if (easy || hard) evidence.push(`${easy} too easy, ${hard} too hard`);
  if (uncovered) evidence.push(`${uncovered} not covered by the lessons`);
  return { findings, evidence, flagged };
}

/* ── content (tutor index) ── */

export interface ContentLessonInput {
  lessonId: number;
  title: string;
  contentType: string;
  /** Stated minutes, null when not set. */
  minutes: number | null;
  indexable: boolean;
  /** Sources with readable chunks. */
  readable: number;
  /** Sources that exist but could not be read. */
  unreadable: number;
  hasCaptions: boolean;
  /** Estimated minutes from the index: text at 200 words a minute, media by its length. */
  estimatedMinutes: number | null;
}

export function contentFindings(lessons: ContentLessonInput[]): { findings: Finding[]; evidence: string[] } {
  const findings: Finding[] = [];
  const evidence: string[] = [];
  const indexable = lessons.filter((l) => l.indexable);
  const unread = indexable.filter((l) => l.readable === 0);
  const noCaptions = indexable.filter((l) => l.contentType === 'video' && !l.hasCaptions);
  const long = indexable.filter((l) => l.minutes && l.estimatedMinutes && l.estimatedMinutes > l.minutes * 1.5 + 5);
  evidence.push(`${indexable.length - unread.length} of ${indexable.length} lessons readable`);
  for (const l of unread) {
    findings.push({
      area: 'content', lessonId: l.lessonId,
      severity: unread.length * 4 > indexable.length ? 'fix_first' : 'needs_a_look',
      text: `"${l.title}" couldn't be read${l.unreadable ? ' (its file failed or is not supported)' : ' (nothing indexed yet)'}`,
    });
  }
  for (const l of noCaptions) {
    findings.push({ area: 'content', severity: 'needs_a_look', lessonId: l.lessonId, text: `Video "${l.title}" has no captions file` });
  }
  for (const l of long) {
    findings.push({ area: 'content', severity: 'needs_a_look', lessonId: l.lessonId, text: `"${l.title}" looks like about ${l.estimatedMinutes} minutes but says ${l.minutes}` });
  }
  if (noCaptions.length) evidence.push(`${noCaptions.length} video${noCaptions.length === 1 ? '' : 's'} without captions`);
  if (long.length) evidence.push(`${long.length} lesson${long.length === 1 ? '' : 's'} longer than stated`);
  return { findings, evidence };
}

export function areaResult(key: Finding['area'], label: string, findings: Finding[], evidence: string[], checked = true): AreaResult {
  return { key, label, status: checked ? worst(findings) : null, evidence };
}

/** The top three fixes: Fix first before Needs a look, lesson-specific first. */
export function topFixes(findings: Finding[], n = 3): Finding[] {
  return [...findings]
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'fix_first' ? -1 : 1) || (b.lessonId ? 1 : 0) - (a.lessonId ? 1 : 0))
    .slice(0, n);
}

const STOP = new Set(['what', 'which', 'when', 'where', 'there', 'their', 'these', 'those', 'should', 'would', 'could', 'about', 'with', 'from', 'that', 'this', 'into', 'have', 'does', 'following', 'true', 'false', 'correct', 'answer', 'best', 'most', 'least', 'none', 'above', 'below', 'other', 'than', 'then', 'they', 'them', 'your', 'were', 'will', 'must', 'before', 'after', 'each', 'every']);

/** Up to six distinctive words of a question (and its right answer), [a-z0-9] only. */
export function keyTerms(text: string): string[] {
  const words = (text.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w));
  return [...new Set(words)].sort((a, b) => b.length - a.length).slice(0, 6);
}

/** Covered when one chunk holds at least half the key terms (at least 2). */
export function isCovered(best: number, terms: number): boolean {
  return best >= Math.max(2, Math.ceil(terms / 2));
}
