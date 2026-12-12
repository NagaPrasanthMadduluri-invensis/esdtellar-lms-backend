import { NOT_COVERED } from './tutor.prompt';

/**
 * After the model answers (v2 docs/ai-tutor/04 §5, 03 §3): map chunk handles
 * to server-built citations, drop handles the model invented, and decide
 * whether the answer is grounded enough to show.
 */

export interface RetrievedForCitation {
  handle: string;
  label: string;
  contentType: string;
  lessonId: number;
  lessonPublicId: string | null;
  assetRef: string;
  locator: Record<string, unknown>;
  text: string;
}

export interface TutorCitation {
  id: string;
  content_type: string;
  label: string;
  lesson_id: string | number;
  asset_id: string;
  locator_json: Record<string, unknown>;
  snippet: string;
}

const HANDLE = /\[\[\s*(c\d{1,3})\s*\]\]/gi;

/**
 * Some models group handles: "[[c1], [c2]]" or "[[c1, c2]]". Normalise to
 * "[[c1]] [[c2]]" first, or a good answer would look uncited (research
 * 2026-12-12, Gemini).
 */
export function normaliseHandles(text: string): string {
  return text.replace(/\[\[\s*(c\d{1,3}(?:\s*\]?\s*,\s*\[?\s*c\d{1,3})+)\s*\]\]/gi, (_m, inner: string) =>
    (inner.match(/c\d{1,3}/gi) ?? []).map((h) => `[[${h}]]`).join(' '),
  );
}

function snippetOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= 240 ? flat : `${flat.slice(0, 239).trimEnd()}…`;
}

/** Sentences for the uncited-share check; list items count as sentences. */
function sentences(markdown: string): string[] {
  // "Fact. [[c1]] Next fact." — a handle after the full stop belongs to the
  // sentence before it.
  return markdown
    .replace(/([.!?])\s*((?:\[\[\s*c\d{1,3}\s*\]\]\s*)+)/gi, ' $2$1 ')
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[A-Z0-9*_`(])/))
    .map((s) => s.replace(/^\s*([-*]|\d+[.)])\s+/, '').trim())
    .filter((s) => s.length > 0);
}

/** Sentences allowed without a citation: questions back to the learner, "not covered" notes, greetings. */
function exempt(sentence: string): boolean {
  const s = sentence.toLowerCase();
  return (
    /\?\s*$/.test(sentence) ||
    /(does not|doesn't|do not|don't|isn't|is not) (cover|say|mention|include)/.test(s) ||
    /not covered/.test(s) ||
    /^(hi|hello|great question|good question|sure|of course)\b/.test(s)
  );
}

export interface GroundingResult {
  grounded: boolean;
  /** The answer with handles rewritten to their labels, e.g. "[04:15]". */
  answer: string;
  citations: TutorCitation[];
  reason?: 'not_covered' | 'no_citations' | 'too_many_uncited' | 'empty';
}

export function groundAnswer(
  raw: string | null | undefined,
  retrieved: RetrievedForCitation[],
  maxUncitedShare = 0.3,
): GroundingResult {
  const text = normaliseHandles((raw ?? '').trim());
  if (!text) return { grounded: false, answer: '', citations: [], reason: 'empty' };
  if (text === NOT_COVERED || text.startsWith(NOT_COVERED)) {
    return { grounded: false, answer: '', citations: [], reason: 'not_covered' };
  }

  const byHandle = new Map(retrieved.map((r) => [r.handle.toLowerCase(), r]));
  const used: RetrievedForCitation[] = [];
  const answer = text.replace(HANDLE, (_m, handle: string) => {
    const hit = byHandle.get(handle.toLowerCase());
    if (!hit) return ''; // invented handle: removed, never a citation
    if (!used.includes(hit)) used.push(hit);
    return `[${hit.label}]`;
  }).replace(/[ \t]+([.,;:!?])/g, '$1').replace(/[ \t]{2,}/g, ' ');

  if (!used.length) return { grounded: false, answer: '', citations: [], reason: 'no_citations' };

  // Uncited share, judged on the text before rewriting so labels count as citations.
  const all = sentences(text).filter((s) => !exempt(s));
  const uncited = all.filter((s) => !/\[\[\s*c\d{1,3}\s*\]\]/i.test(s));
  if (all.length > 0 && uncited.length / all.length > maxUncitedShare) {
    return { grounded: false, answer: '', citations: [], reason: 'too_many_uncited' };
  }

  return {
    grounded: true,
    answer: answer.trim(),
    citations: used.map((r, i) => ({
      id: `c${i + 1}`,
      content_type: r.contentType,
      label: r.label,
      lesson_id: r.lessonPublicId ?? r.lessonId,
      asset_id: r.assetRef,
      locator_json: r.locator,
      snippet: snippetOf(r.text),
    })),
  };
}

/** Follow-ups: at most 3, short, plain text. */
export function cleanFollowups(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.replace(/[<>[\]]/g, '').replace(/\s+/g, ' ').trim())
    .filter((x) => x.length > 0 && x.length <= 90)
    .slice(0, 3);
}
