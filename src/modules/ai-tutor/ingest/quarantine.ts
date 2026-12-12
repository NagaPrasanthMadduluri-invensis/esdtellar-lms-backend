/**
 * The answer-key quarantine (v2 docs/ai-tutor/02 §9, guardrail 2). Pure.
 *
 * Pages or sections HEADED "Answer key", "Answers", "Solutions", "Marking
 * scheme", "Rubric" or "Instructor notes/guide" are dropped before chunking and
 * counted; a file whose NAME says the same is skipped whole. False positives
 * (too much left out) are preferred over false negatives, and admins see the
 * count in the tutor readiness view, so a wrong exclusion is visible.
 *
 * Assessment tables are never read by the ingester at all, and quiz/session
 * lessons are never planned (asset-plan.ts) — this file only covers what can
 * hide inside ordinary content.
 */

const TERMS =
  "answer[\\s_-]*keys?|answers|answer[\\s_-]*sheets?|solutions|" +
  "solution[\\s_-]*(?:keys?|manuals?|sheets?|sets?)|solution(?=\\s*(?::|$|to\\b|for\\s+(?:exercise|question|problem|activity|task)))|" +
  "marking[\\s_-]*schemes?|mark[\\s_-]*schemes?|(?:grading|scoring|assessment)?[\\s_-]*rubrics?|" +
  "instructor'?s?[\\s_-]*(?:notes?|guides?|manuals?|editions?)|" +
  "facilitator'?s?[\\s_-]*(?:notes?|guides?)|trainer'?s?[\\s_-]*(?:notes?|guides?)";

/** A heading that STARTS with one of the words ("Answers to chapter 3", "Rubric"). */
const HEADING = new RegExp(`^\\s*(?:\\d+[.)]?\\s*|[A-Z][.)]\\s+)?(?:the\\s+)?(?:${TERMS})\\b`, 'i');

/** A file or resource name that CONTAINS one of the words anywhere. */
const FILE_NAME = new RegExp(`(?:^|[^a-z])(?:${TERMS})(?:[^a-z]|$)`, 'i');

/** Longest heading that is still treated as a heading (a sentence is not). */
const MAX_HEADING_CHARS = 80;

export function isQuarantineHeading(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = text.trim();
  return t.length > 0 && t.length <= MAX_HEADING_CHARS && HEADING.test(t);
}

export function isQuarantineFileName(...names: Array<string | null | undefined>): boolean {
  return names.some((n) => !!n && FILE_NAME.test(n));
}

/**
 * Tracks whether the reader is inside a quarantined part of a document.
 *
 * `rank` is how important a heading is — bigger is higher (an H1 outranks an
 * H2; a 24 pt line outranks an 18 pt one). A matching heading switches the
 * quarantine on at its rank; it stays on through lower-ranked headings (the
 * answer key's own sub-sections) and switches off at the next NON-matching
 * heading of the same or higher rank.
 */
export class QuarantineTracker {
  private activeRank: number | null = null;

  /** Feed a heading; returns whether content under it is quarantined. */
  heading(text: string, rank: number): boolean {
    if (isQuarantineHeading(text)) {
      if (this.activeRank === null || rank > this.activeRank) this.activeRank = rank;
      return true;
    }
    if (this.activeRank !== null && rank >= this.activeRank * 0.95) {
      this.activeRank = null;
    }
    return this.activeRank !== null;
  }

  get active(): boolean {
    return this.activeRank !== null;
  }
}
