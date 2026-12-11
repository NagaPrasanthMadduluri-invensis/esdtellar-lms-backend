/**
 * How a lesson counts as complete (0107, brief 2026-12-11 item 5).
 *
 * CODE, not data, like `lesson-content.ts` beside it: each method carries a
 * rule the server enforces when a learner asks to complete the lesson.
 *
 *   opened           The player completes the lesson when the learner opens
 *                    it. Server: `POST /learner/lessons/:id/complete` is
 *                    accepted (today's behaviour for every non-package type).
 *   manual           The learner presses "Mark as complete"; the player must
 *                    not complete it on open. Server: accepted, as `opened`
 *                    — the difference is the player's, and is stored so the
 *                    player can tell.
 *   viewed_percent   Video only. Completes once the learner has watched at
 *                    least `completion_threshold` percent of the video's
 *                    measured length (`lesson_video_progress.watched_seconds`
 *                    against `lessons.video_duration_seconds`). A video with
 *                    no measured length (a linked video) cannot be measured,
 *                    so the request is accepted, as `opened`.
 *   time_spent       Completes once the learner has spent at least
 *                    `completion_threshold` minutes: measured watch time for
 *                    a video, time since the learner first opened the lesson
 *                    (`lesson_views`) for everything else.
 *   package_reported SCORM / xAPI / cmi5 only: the package reports completion
 *                    through its runtime; the learner cannot complete it by
 *                    hand.
 *
 * NULL in the column means "the type's default" (`defaultCompletionMethod`),
 * and keeps EXACTLY today's behaviour — including that a SCORM lesson with no
 * stored method still accepts a hand completion, as it always has. Only an
 * explicitly stored `package_reported` refuses one.
 */

export const COMPLETION_METHODS = [
  'opened',
  'manual',
  'viewed_percent',
  'time_spent',
  'package_reported',
] as const;
export type CompletionMethod = (typeof COMPLETION_METHODS)[number];

/** Bounds of `completion_threshold`, per method that takes one. */
export const COMPLETION_THRESHOLD_BOUNDS: Partial<Record<CompletionMethod, { min: number; max: number; unit: string }>> = {
  viewed_percent: { min: 1, max: 100, unit: 'percent' },
  time_spent: { min: 1, max: 600, unit: 'minutes' },
};

const PACKAGE_TYPES = new Set(['scorm']);

/** Methods an admin may choose for a lesson of this type. */
export function completionMethodsFor(contentType: string): CompletionMethod[] {
  if (PACKAGE_TYPES.has(contentType)) return ['package_reported'];
  if (contentType === 'video') return ['opened', 'manual', 'viewed_percent', 'time_spent'];
  return ['opened', 'manual', 'time_spent'];
}

/** What a NULL `completion_method` means for this type (today's behaviour). */
export function defaultCompletionMethod(contentType: string): CompletionMethod {
  return PACKAGE_TYPES.has(contentType) ? 'package_reported' : 'opened';
}

export function effectiveCompletionMethod(contentType: string, stored: string | null | undefined): CompletionMethod {
  return (stored as CompletionMethod | null | undefined) ?? defaultCompletionMethod(contentType);
}

/**
 * Validates a method + threshold against the lesson's (merged) type and
 * returns what to store. Throws a readable message (the caller maps it to
 * 422). A method with no threshold stores a null threshold whatever was sent.
 */
export function resolveCompletionSettings(
  contentType: string,
  method: string | null,
  threshold: number | null,
): { method: CompletionMethod | null; threshold: number | null } {
  if (method === null) return { method: null, threshold: null };
  const allowed = completionMethodsFor(contentType);
  if (!allowed.includes(method as CompletionMethod)) {
    throw new Error(
      `completion_method must be one of: ${allowed.join(', ')} for a ${contentType} lesson`,
    );
  }
  const bounds = COMPLETION_THRESHOLD_BOUNDS[method as CompletionMethod];
  if (!bounds) return { method: method as CompletionMethod, threshold: null };
  if (threshold === null || !Number.isInteger(threshold) || threshold < bounds.min || threshold > bounds.max) {
    throw new Error(
      `completion_threshold must be a whole number of ${bounds.unit} from ${bounds.min} to ${bounds.max} for ${method}`,
    );
  }
  return { method: method as CompletionMethod, threshold };
}

export interface CompletionFacts {
  contentType: string;
  method: string | null;
  threshold: number | null;
  /** Measured video length, seconds; null when unknown. */
  videoDurationSeconds: number | null;
  /** Best watch time so far, seconds. */
  watchedSeconds: number;
  /** Minutes since the learner first opened the lesson; null if never. */
  minutesSinceFirstOpen: number | null;
}

/**
 * May the learner complete this lesson now? Null when yes; otherwise the
 * sentence to show them.
 */
export function completionBlocker(f: CompletionFacts): string | null {
  switch (f.method) {
    case null:
    case undefined:
    case 'opened':
    case 'manual':
      return null;
    case 'package_reported':
      return 'This lesson is completed by its package when you finish it in the player.';
    case 'viewed_percent': {
      const pct = f.threshold ?? 100;
      if (!f.videoDurationSeconds || f.videoDurationSeconds <= 0) return null;
      const needed = Math.ceil((f.videoDurationSeconds * pct) / 100);
      return f.watchedSeconds >= needed
        ? null
        : `Watch at least ${pct}% of the video to complete this lesson.`;
    }
    case 'time_spent': {
      const minutes = f.threshold ?? 0;
      const spent =
        f.contentType === 'video'
          ? f.watchedSeconds / 60
          : (f.minutesSinceFirstOpen ?? 0);
      return spent >= minutes
        ? null
        : `Spend at least ${minutes} minute${minutes === 1 ? '' : 's'} on this lesson to complete it.`;
    }
    default:
      return null;
  }
}
