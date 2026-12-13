/**
 * The chunker (v2 docs/ai-tutor/02 §2). Pure.
 *
 *  - Target 350–600 tokens, hard max 900.
 *  - A UNIT is a run of consecutive blocks with the same locator (one page,
 *    one section, one caption window). Chunks never cross units, so every
 *    chunk has exactly one citation target; the 60-token overlap is taken
 *    only from the previous chunk of the SAME unit.
 *  - Code blocks, lists and tables are never split: one over the target
 *    becomes its own chunk. Only beyond ABSOLUTE_MAX (far past any lesson
 *    table) is one cut at line boundaries, so a pathological block cannot
 *    exceed what an embedding model accepts.
 *  - Paragraphs over the hard max are cut at sentence ends.
 *  - Tiny pieces (< 80 tokens) are merged with their neighbour in the unit.
 *  - Guard for every content type: `data:` URIs, base64 blobs and long runs
 *    without words are dropped, literal markup in prose becomes its visible
 *    words (text-hygiene.ts), and a "word" longer than the cap is cut by
 *    characters, so no chunk is ever over the hard max (prose) or
 *    ABSOLUTE_MAX_TOKENS (an atomic block). Seen: one 254,000-character chunk
 *    from a page whose text held `<img src="data:image/jpeg;base64,…">`.
 */
import { approxTokens } from '@/common/tutor-content';

import type { Block, Chunk } from './ingest.types';
import { dropBlobs, isSuspicious, markupToText } from './text-hygiene';

export interface ChunkOptions {
  minTokens: number;
  maxTokens: number;
  hardMaxTokens: number;
  overlapTokens: number;
  tinyTokens: number;
}

export const CHUNK_DEFAULTS: ChunkOptions = {
  minTokens: 350,
  maxTokens: 600,
  hardMaxTokens: 900,
  overlapTokens: 60,
  tinyTokens: 80,
};

/** Beyond this even an atomic block (table, code, list) is cut by lines. */
export const ABSOLUTE_MAX_TOKENS = 4000;

const ATOMIC = new Set(['code', 'list', 'table']);

/** Stable key for "same locator": key order does not matter. */
export function locatorKey(locator: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(locator).sort().map((k) => [k, locator[k] ?? null]));
}

interface Piece {
  text: string;
  atomic: boolean;
}

/** Sentence-ish split; keeps the terminator with its sentence. */
function sentences(text: string): string[] {
  const parts = text.match(/[^.!?…\n]+(?:[.!?…]+["')\]]*|\n+|$)\s*/g);
  return (parts ?? [text]).map((s) => s).filter((s) => s.trim().length > 0);
}

/** Cut text into pieces of at most `max` tokens, at sentence (or word) boundaries. */
function splitLong(text: string, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  };
  for (const s of sentences(text)) {
    if (approxTokens(s) > max) {
      // One enormous "sentence": fall back to words.
      push();
      let w = '';
      for (const word of s.split(/(\s+)/)) {
        if (approxTokens(w + word) > max && w.trim()) {
          out.push(w.trim());
          w = '';
        }
        // A single "word" over the cap (no spaces at all): cut by characters.
        let rest = word;
        while (approxTokens(rest) > max) {
          out.push(rest.slice(0, max * 4));
          rest = rest.slice(max * 4);
        }
        w += rest;
      }
      cur = w;
      continue;
    }
    if (approxTokens(cur + s) > max) push();
    cur += s;
  }
  push();
  return out;
}

/** Cut an over-large atomic block at line boundaries. */
function splitLines(text: string, max: number): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  for (const line of text.split('\n')) {
    if (cur.length && approxTokens([...cur, line].join('\n')) > max) {
      out.push(cur.join('\n'));
      cur = [];
    }
    cur.push(line);
  }
  if (cur.length) out.push(cur.join('\n'));
  return out.flatMap((p) => (approxTokens(p) > max ? splitLong(p, max) : [p]));
}

/** The last ~`tokens` tokens of a text, starting at a word boundary. */
export function tail(text: string, tokens: number): string {
  const chars = tokens * 4;
  if (text.length <= chars) return text;
  const cut = text.slice(text.length - chars);
  const space = cut.search(/\s/);
  return (space >= 0 ? cut.slice(space) : cut).trim();
}

function piecesOf(blocks: Block[], o: ChunkOptions): Piece[] {
  const out: Piece[] = [];
  for (const b of blocks) {
    const text = cleanText(b.text, b.kind);
    if (!text) continue;
    const atomic = ATOMIC.has(b.kind);
    const t = approxTokens(text);
    if (atomic) {
      if (t > ABSOLUTE_MAX_TOKENS) {
        for (const p of splitLines(text, o.hardMaxTokens)) out.push({ text: p, atomic: true });
      } else out.push({ text, atomic: true });
    } else if (t > o.hardMaxTokens) {
      for (const p of splitLong(text, o.maxTokens)) out.push({ text: p, atomic: false });
    } else out.push({ text, atomic: false });
  }
  return out;
}

/** A block's text without blobs, and without literal markup unless it is code. */
export function cleanText(text: string, kind: Block['kind']): string {
  const plain = dropBlobs(text);
  return (kind === 'code' ? plain : markupToText(plain)).trim();
}

const join = (a: string, b: string) => (a ? `${a}\n\n${b}` : b);

/** Pack one unit's pieces into chunk bodies (without overlap). */
function pack(pieces: Piece[], o: ChunkOptions): string[] {
  const bodies: string[] = [];
  let cur = '';
  for (const p of pieces) {
    if (!cur) {
      cur = p.text;
      continue;
    }
    const merged = join(cur, p.text);
    const mt = approxTokens(merged);
    const ct = approxTokens(cur);
    const fits =
      mt <= o.maxTokens ||
      // still under the target floor, or the current piece is tiny: may grow to the hard max
      ((ct < o.minTokens || ct < o.tinyTokens || approxTokens(p.text) < o.tinyTokens) && mt <= o.hardMaxTokens);
    if (fits) cur = merged;
    else {
      bodies.push(cur);
      cur = p.text;
    }
  }
  if (cur) bodies.push(cur);
  // A tiny last body joins the one before it when that stays under the hard max.
  if (bodies.length > 1) {
    const last = bodies[bodies.length - 1];
    const prev = bodies[bodies.length - 2];
    if (approxTokens(last) < o.tinyTokens && approxTokens(join(prev, last)) <= o.hardMaxTokens) {
      bodies.splice(bodies.length - 2, 2, join(prev, last));
    }
  }
  return bodies;
}

/** Blocks → chunks. Each chunk carries exactly one locator. */
export function chunkBlocks(blocks: Block[], options: Partial<ChunkOptions> = {}): Chunk[] {
  const o = { ...CHUNK_DEFAULTS, ...options };
  const chunks: Chunk[] = [];
  let i = 0;
  while (i < blocks.length) {
    const key = locatorKey(blocks[i].locator);
    let j = i;
    while (j < blocks.length && locatorKey(blocks[j].locator) === key) j++;
    const unit = blocks.slice(i, j);
    const heading = unit.find((b) => b.heading)?.heading ?? null;
    // Room for the overlap, so body + overlap stays within the hard max.
    const room = { ...o, hardMaxTokens: o.hardMaxTokens - o.overlapTokens };
    const bodies = pack(piecesOf(unit, room), room)
      // Last guard: nothing leaves over the absolute cap, whatever its kind.
      .flatMap((b) => (approxTokens(b) > ABSOLUTE_MAX_TOKENS - o.overlapTokens ? splitLines(b, o.hardMaxTokens - o.overlapTokens) : [b]));
    bodies.forEach((body, n) => {
      const overlap = n > 0 && o.overlapTokens > 0 ? tail(bodies[n - 1], o.overlapTokens) : '';
      const text = overlap ? `${overlap}\n\n${body}` : body;
      chunks.push({
        text,
        locator: unit[0].locator,
        heading,
        tokenCount: approxTokens(text),
        suspicious: isSuspicious(text),
      });
    });
    i = j;
  }
  return chunks;
}
