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

/** Sentences of one block; a handle after the full stop belongs to the sentence before it. */
function sentences(markdown: string): string[] {
  // "Fact. [[c1]] Next fact." — a handle after the full stop belongs to the
  // sentence before it.
  return markdown
    .replace(/([.!?])\s*((?:\[\[\s*c\d{1,3}\s*\]\]\s*)+)/gi, ' $2$1 ')
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[A-Z0-9*_`(])/))
    .map((s) => s.replace(/^\s*([-*•]|\d+[.)])\s+/, '').trim())
    .filter((s) => s.length > 0);
}

/** Sentences allowed without a citation: questions back to the learner, "not covered" notes, greetings, "I could only read part". */
function exempt(sentence: string): boolean {
  const s = sentence.toLowerCase().replace(/[’]/g, "'");
  return (
    /\?\s*$/.test(sentence) ||
    /(does not|doesn't|do not|don't|isn't|is not) (cover|say|mention|include)/.test(s) ||
    /not covered/.test(s) ||
    /(could only read|can only read|couldn't read|could not read|can't read|cannot read|not (yet )?readable|only (read )?part of)/.test(s) ||
    /haven't completed|have not completed/.test(s) ||
    /^(hi|hello|great question|good question|sure|of course)\b/.test(s)
  );
}

/** One paragraph or one list item of the answer. */
interface Block {
  text: string;
  list: boolean;
}

const LIST_ITEM = /^\s*([-*•]|\d+[.)])\s+/;

/** Paragraphs (split on blank lines) and list items (one block each). */
export function answerBlocks(markdown: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ text: para.join('\n'), list: false });
    para = [];
  };
  for (const line of markdown.split('\n')) {
    if (!line.trim()) { flush(); continue; }
    if (LIST_ITEM.test(line)) { flush(); out.push({ text: line.trim(), list: true }); continue; }
    if (/^\s*#{1,6}\s/.test(line)) { flush(); out.push({ text: line.trim(), list: false }); continue; }
    // A wrapped continuation of a list item stays with it.
    const last = out[out.length - 1];
    if (!para.length && last?.list && /^\s{2,}\S/.test(line)) { last.text += ` ${line.trim()}`; continue; }
    para.push(line.trim());
  }
  flush();
  return out;
}

/** A lead-in ("Here are the key points:"), a heading or a bold-only title: never needs a citation. */
function isLeadIn(text: string): boolean {
  const t = text.replace(LIST_ITEM, '').trim();
  return (/:\s*$/.test(t) && t.length <= 160) || /^#{1,6}\s/.test(t) || /^\*\*[^*]{1,80}\*\*:?$/.test(t);
}

export interface GroundingResult {
  grounded: boolean;
  /** The answer with handles rewritten to their labels, e.g. "[04:15]". */
  answer: string;
  citations: TutorCitation[];
  /** ok: shown as written; trimmed: uncited blocks were dropped and the cited rest shown. */
  reason: 'ok' | 'trimmed' | 'not_covered' | 'no_citations' | 'too_many_uncited' | 'empty';
  /** Counts only (for the log): never any answer text. */
  stats: { blocks: number; factual: number; cited: number; dropped: number; inventedHandles: number };
}

/** Uncited factual blocks above this share and the answer is trimmed or refused. */
export const MAX_UNCITED_BLOCK_SHARE = 0.34;

/**
 * Grounding by block (paragraph or list item), not by sentence: a valid
 * handle at the end of a paragraph or bullet covers every sentence in it.
 * Models write "two sentences, then the handle", and judging each sentence
 * threw good answers away (production, 2026-12-13).
 *
 *  - An invented handle is removed and never becomes a citation.
 *  - No valid handle anywhere → refused (no_citations).
 *  - A block is cited when its last sentence carries a valid handle, or more
 *    than half its sentences do. Lead-ins ("Key points:"), headings,
 *    questions back to the learner and "not covered" / "could only read part"
 *    notes are exempt.
 *  - Uncited share of the other blocks ≤ 0.34 → shown as written. Above that,
 *    the uncited blocks are dropped and the cited ones kept, if they are at
 *    least a third of the factual blocks; otherwise refused.
 */
export function groundAnswer(
  raw: string | null | undefined,
  retrieved: RetrievedForCitation[],
  maxUncitedShare = MAX_UNCITED_BLOCK_SHARE,
): GroundingResult {
  const stats = { blocks: 0, factual: 0, cited: 0, dropped: 0, inventedHandles: 0 };
  const refuse = (reason: GroundingResult['reason']): GroundingResult => ({ grounded: false, answer: '', citations: [], reason, stats });
  const text = normaliseHandles((raw ?? '').trim());
  if (!text) return refuse('empty');
  if (text === NOT_COVERED || text.startsWith(NOT_COVERED)) return refuse('not_covered');

  const byHandle = new Map(retrieved.map((r) => [r.handle.toLowerCase(), r]));
  stats.inventedHandles = [...text.matchAll(HANDLE)].filter((m) => !byHandle.has(m[1].toLowerCase())).length;
  const valid = (s: string) => [...s.matchAll(HANDLE)].some((m) => byHandle.has(m[1].toLowerCase()));
  if (!valid(text)) return refuse('no_citations');

  const blocks = answerBlocks(text).map((b) => {
    const ss = sentences(b.text);
    const leadIn = isLeadIn(b.text);
    const isExempt = leadIn || (ss.length > 0 && ss.every(exempt));
    // Questions and "not covered" notes inside a paragraph don't need the handle.
    const facts = ss.filter((x) => valid(x) || !exempt(x));
    const citedCount = facts.filter(valid).length;
    const cited = facts.length > 0 && (valid(facts[facts.length - 1]) || citedCount / facts.length > 0.5);
    return { ...b, leadIn, exempt: isExempt && !cited, cited };
  });
  const factual = blocks.filter((b) => !b.exempt);
  const citedBlocks = factual.filter((b) => b.cited);
  stats.blocks = blocks.length;
  stats.factual = factual.length;
  stats.cited = citedBlocks.length;

  let kept = blocks;
  let reason: GroundingResult['reason'] = 'ok';
  const uncitedShare = factual.length ? (factual.length - citedBlocks.length) / factual.length : 0;
  if (!citedBlocks.length) return refuse('too_many_uncited');
  if (uncitedShare > maxUncitedShare) {
    if (citedBlocks.length / factual.length < 1 / 3) return refuse('too_many_uncited');
    kept = blocks.filter((b) => b.cited || b.exempt);
    // A lead-in only stays if a kept list item follows it.
    kept = kept.filter((b, i) => !b.leadIn || b.cited || (kept[i + 1]?.list ?? false));
    stats.dropped = blocks.length - kept.length;
    reason = 'trimmed';
  }

  const used: RetrievedForCitation[] = [];
  const rewrite = (t: string) =>
    t.replace(HANDLE, (_m, handle: string) => {
      const hit = byHandle.get(handle.toLowerCase());
      if (!hit) return ''; // invented handle: removed, never a citation
      if (!used.includes(hit)) used.push(hit);
      return `[${hit.label}]`;
    }).replace(/[ \t]+([.,;:!?])/g, '$1').replace(/[ \t]{2,}/g, ' ').trim();
  const answer = kept
    .map((b, i) => (i === 0 ? '' : b.list && (kept[i - 1].list || kept[i - 1].leadIn) ? '\n' : '\n\n') + rewrite(b.text))
    .join('')
    .trim();
  if (!used.length) return refuse('no_citations');

  return {
    grounded: true,
    answer,
    reason,
    stats,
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
