/**
 * Course stage: the one tag a learner sees on a Course in Home's Do now
 * ("Building momentum · Next stop: halfway"). Catalogue-as-code, like badges
 * and notifications: fixed product copy, the same answer for every screen
 * that reads it (owner, 2026-12-08).
 *
 * The LABEL is fixed per stage; the MESSAGE is built from the Course's own
 * data (minutes left, best score, pass mark, due date, the next lesson). The
 * first rule that matches wins, in this order:
 *
 *   waiting   locked, a request for more time is pending
 *   locked    locked (can ask, or no requests left)
 *   overdue   past the due date (a failed one reads "Retake to pass")
 *   dueSoon   due today, tomorrow or the day after, not finished
 *   retake    tried the assessment and missed
 *   ready     every lesson done, assessment not taken yet
 *   done      completed
 *   none / start / momentum / halfway / almost / final   by % complete
 *
 * Never an encouraging stage beside "Overdue": the status comes first.
 */
import { indiaDayOf } from '@/tz';

export type CourseStageKey =
  | 'waiting'
  | 'locked'
  | 'overdue'
  | 'dueSoon'
  | 'retake'
  | 'ready'
  | 'done'
  | 'none'
  | 'start'
  | 'momentum'
  | 'halfway'
  | 'almost'
  | 'final';

export interface CourseStageDef {
  key: CourseStageKey;
  label: string;
  /** Icon name in the learner icon set. */
  icon: string;
  /** setback | progress | done | idle: the tag's colour family. */
  tone: 'setback' | 'progress' | 'done' | 'idle';
}

export const COURSE_STAGES: Record<CourseStageKey, CourseStageDef> = {
  waiting: { key: 'waiting', label: 'Waiting for L&D', icon: 'clock', tone: 'idle' },
  locked: { key: 'locked', label: 'Locked', icon: 'lock', tone: 'idle' },
  overdue: { key: 'overdue', label: 'Overdue', icon: 'alert', tone: 'setback' },
  dueSoon: { key: 'dueSoon', label: 'Due soon', icon: 'clock', tone: 'setback' },
  retake: { key: 'retake', label: 'Retake to pass', icon: 'refresh', tone: 'setback' },
  ready: { key: 'ready', label: 'Ready for the assessment', icon: 'form', tone: 'progress' },
  done: { key: 'done', label: 'Completed', icon: 'check-c', tone: 'done' },
  none: { key: 'none', label: 'Not started', icon: 'play', tone: 'idle' },
  start: { key: 'start', label: 'Getting started', icon: 'zap', tone: 'progress' },
  momentum: { key: 'momentum', label: 'Building momentum', icon: 'trend-up', tone: 'progress' },
  halfway: { key: 'halfway', label: 'Over halfway', icon: 'flag', tone: 'progress' },
  almost: { key: 'almost', label: 'Almost there', icon: 'target', tone: 'progress' },
  final: { key: 'final', label: 'Final stretch', icon: 'trophy', tone: 'progress' },
};

export interface CourseStageInput {
  status: 'assigned' | 'in-progress' | 'completed' | 'failed';
  /** 0..100, partial SCORM progress included. */
  pct: number;
  /** The displayed due date, YYYY-MM-DD, or null. */
  dueDate: string | null;
  /** Today in the reporting day, YYYY-MM-DD. */
  today: string;
  locked: boolean;
  extension: { pending: boolean; requestsLeft: number; pendingSince?: string | null };
  bestScore: number | null;
  passingScore: number;
  totalMinutes: number;
  remainingMinutes: number;
  /** Minutes of the next lesson not yet done, when known. */
  nextLessonMinutes?: number | null;
  /** Points earned for the course, when completed and known. */
  earnedPoints?: number | null;
}

export interface CourseStage extends CourseStageDef {
  message: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "27 min", "1 h", "1 h 10 min". */
export function stageMinutes(m: number): string {
  const n = Math.max(0, Math.round(Number(m) || 0));
  if (n < 60) return `${n} min`;
  const h = Math.floor(n / 60);
  const r = n % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

/** How long the rest takes: one short sitting (<= 20 min), one sitting (<= 45), else ~30-min sittings. */
export function stageSittings(m: number): string | null {
  const n = Math.max(0, Math.round(Number(m) || 0));
  if (!n) return null;
  if (n <= 20) return 'one short sitting';
  if (n <= 45) return 'one sitting';
  return `about ${Math.ceil(n / 30)} sittings of 30 min`;
}

/** Whole days from `from` to `to` (both YYYY-MM-DD); negative when `to` is earlier. */
function daysBetween(from: string, to: string): number {
  const a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10));
  const b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}

function dayLabel(iso: string): string {
  return `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function courseStage(c: CourseStageInput): CourseStage {
  const at = (key: CourseStageKey, message: string): CourseStage => ({ ...COURSE_STAGES[key], message });
  const left = Math.max(0, Math.round(c.remainingMinutes));
  const toGo = left ? `${stageMinutes(left)} to go` : null;
  const best = c.bestScore !== null ? Math.round(c.bestScore) : null;
  const scoreLine = best !== null ? `best ${best}%, you need ${c.passingScore}%` : `you need ${c.passingScore}%`;
  const due = c.dueDate && c.status !== 'completed' ? daysBetween(c.today, c.dueDate) : null;

  if (c.status !== 'completed' && c.locked) {
    if (c.extension.pending) {
      const since = c.extension.pendingSince ? `Asked on ${dayLabel(indiaDayOf(c.extension.pendingSince) ?? c.extension.pendingSince.slice(0, 10))}, you` : 'You';
      return at('waiting', `${since} can carry on once they reply`);
    }
    return c.extension.requestsLeft > 0
      ? at('locked', 'Past the due date · ask for more time')
      : at('locked', 'Contact your L&D team to reopen it');
  }
  if (due !== null && due < 0) {
    const late = plural(-due, 'day');
    if (c.status === 'failed') return at('retake', `Overdue ${late} · ${scoreLine}`);
    return at('overdue', [`${late} late`, left ? `${stageMinutes(left)} to finish` : 'take the assessment to finish'].join(' · '));
  }
  if (due !== null && due <= 2 && c.status !== 'failed') {
    const when = due === 0 ? 'Due today' : due === 1 ? 'Due tomorrow' : 'Due in 2 days';
    return at('dueSoon', [when, toGo ?? 'take the assessment'].join(' · '));
  }
  if (c.status === 'failed') return at('retake', best !== null ? `Best ${best}%, you need ${c.passingScore}%` : `You need ${c.passingScore}%`);
  if (c.status === 'completed') {
    return at('done', [best !== null ? `Scored ${best}%` : 'Well done', c.earnedPoints ? `${c.earnedPoints} points` : null].filter(Boolean).join(' · '));
  }
  if (c.pct >= 100) return at('ready', `Final assessment · ${c.passingScore}% to pass`);

  const pct = Math.max(0, Math.round(c.pct));
  const total = Math.max(0, c.totalMinutes);
  // Where the next lesson takes the learner, when its length is known.
  const after = c.nextLessonMinutes && total
    ? Math.min(99, Math.round(((total - left + c.nextLessonMinutes) / total) * 100))
    : null;
  if (pct <= 0) return at('none', [total ? `${stageMinutes(total)} in all` : null, stageSittings(total)].filter(Boolean).join(' · ') || 'Ready when you are');
  if (pct < 25) return at('start', after && after > pct ? `The next lesson takes you to ${after}%` : toGo ?? 'Keep going');
  if (pct < 50) return at('momentum', after && after >= 50 ? 'The next lesson takes you past halfway' : 'Next stop: halfway');
  if (pct < 70) return at('halfway', toGo ?? 'The rest is the easy part');
  if (pct < 90) return at('almost', left && left <= 45 ? 'You can finish in one sitting' : toGo ?? 'Keep the pace');
  return at('final', 'One more push to finish');
}
