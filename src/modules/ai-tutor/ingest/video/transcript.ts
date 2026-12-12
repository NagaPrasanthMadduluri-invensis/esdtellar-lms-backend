/**
 * Transcription replies → checked words → one stitched transcript →
 * sentences. Pure.
 *
 * Hosts have answered HTTP 200 with text but no words, with words bunched
 * into one minute, or with 11 % of the words missing (video research
 * 2026-12-12), so every reply is checked before it is used. Segments are not
 * trusted (Scribe returns one per file): sentences are built from the words,
 * with their punctuation taken from the reply's punctuated `text`.
 */
import { stripInvisible } from '../text-hygiene';
import { MIN_SPEECH_WORDS, MIN_WORDS_PER_MINUTE, type Sentence, type Word } from './video.types';

/** Most words a real speaker says in any 60 s. */
const MAX_WORDS_PER_MINUTE = 250;
/** A sentence with no punctuation is still cut after this long, or this many words. */
const MAX_SENTENCE_SECONDS = 30;
const MAX_SENTENCE_WORDS = 80;
/** A pause this long ends a sentence even without punctuation. */
const PAUSE_SECONDS = 2.5;

export type TranscriptCheck = { ok: true; words: Word[] } | { ok: false; why: string };

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Sound labels ("[outro jingle]", "(music)") are not speech. */
const SOUND_LABEL = /^[[(].*[\])]$/;

/** Words of a text, for counting and matching. */
function tokens(text: string): string[] {
  return text.replace(/\[[^\]\n]{0,60}\]|\([^)\n]{0,60}\)/g, ' ').split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t));
}

/** Lower-case letters and digits only, for matching a word to its punctuated form. */
const bare = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '');

/**
 * Check one part's reply and return its words (times relative to the part).
 * `partSeconds` is the length of the audio that was sent.
 */
export function checkTranscription(json: unknown, partSeconds: number): TranscriptCheck {
  if (!json || typeof json !== 'object') return { ok: false, why: 'no reply' };
  const body = json as { text?: unknown; words?: unknown };
  const text = typeof body.text === 'string' ? stripInvisible(body.text) : '';
  const raw = Array.isArray(body.words) ? (body.words as Array<Record<string, unknown>>) : [];
  const words: Word[] = [];
  for (const w of raw) {
    if (!w || typeof w !== 'object') continue;
    const type = typeof w.type === 'string' ? w.type : 'word';
    if (type !== 'word') continue; // 'spacing', 'audio_event'
    const t = typeof w.word === 'string' ? w.word : typeof w.text === 'string' ? w.text : '';
    const clean = stripInvisible(t).trim();
    const start = num(w.start);
    const end = num(w.end);
    if (!clean || SOUND_LABEL.test(clean) || start === null || end === null) continue;
    words.push({ text: clean, start: Math.max(0, start), end: Math.max(start, end) });
  }
  const textWords = tokens(text).length;
  if (textWords === 0 && words.length === 0) return { ok: true, words: [] }; // silence or music
  if (textWords > 0 && words.length === 0) return { ok: false, why: 'text without word timings' };
  if (textWords > 0 && Math.abs(words.length - textWords) > Math.max(2, textWords * 0.1)) {
    return { ok: false, why: `word count ${words.length} vs text ${textWords}` };
  }
  words.sort((a, b) => a.start - b.start);
  if (words[words.length - 1].end > partSeconds + 1) return { ok: false, why: 'words after the end of the audio' };
  // No more than 250 words in any 60 s (two-pointer sweep over start times).
  for (let i = 0, j = 0; j < words.length; j++) {
    while (words[j].start - words[i].start > 60) i++;
    if (j - i + 1 > MAX_WORDS_PER_MINUTE) return { ok: false, why: 'too many words in one minute' };
  }
  return { ok: true, words: punctuate(words, text) };
}

/**
 * Give each word its punctuated spelling from the reply's text, matching in
 * order (with a short look-ahead to resynchronise after a mismatch). Words
 * that do not match keep their own spelling.
 */
export function punctuate(words: Word[], text: string): Word[] {
  const toks = text.split(/\s+/).filter(Boolean).filter((t) => !SOUND_LABEL.test(t));
  let k = 0;
  return words.map((w) => {
    const b = bare(w.text);
    for (let look = 0; look < 4 && k + look < toks.length; look++) {
      if (bare(toks[k + look]) === b) {
        const out = { ...w, text: toks[k + look] };
        k += look + 1;
        return out;
      }
    }
    return w;
  });
}

export interface PartWords {
  index: number;
  /** Seconds from the start of the video where this part's audio starts. */
  offset: number;
  words: Word[];
}

/**
 * Stitch overlapping parts into one transcript. Part i covers
 * [i·P, i·P + P + O]; at each seam the cut is the middle of the overlap, and a
 * word belongs to the part in which its midpoint lies before the cut — so a
 * word in the overlap is taken from whichever part heard it with more context,
 * and never twice. Next to a missing part nothing is cut.
 */
export function stitch(parts: PartWords[], partSeconds: number, overlapSeconds: number): Word[] {
  const out: Word[] = [];
  // A seam is only cut where the neighbouring part is there; next to a part
  // that could not be read, this part's overlap words are kept.
  const present = new Set(parts.map((p) => p.index));
  for (const p of [...parts].sort((a, b) => a.index - b.index)) {
    const lo = present.has(p.index - 1) ? p.index * partSeconds + overlapSeconds / 2 : -Infinity;
    const hi = present.has(p.index + 1) ? (p.index + 1) * partSeconds + overlapSeconds / 2 : Infinity;
    for (const w of p.words) {
      const start = w.start + p.offset;
      const end = w.end + p.offset;
      const mid = (start + end) / 2;
      if (mid >= lo && mid < hi) out.push({ text: w.text, start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

const SENTENCE_END = /[.!?…।॥。！？]["'”’)\]]*$/;

/** Words → sentences, ending at punctuation, a long pause, or a length cap. */
export function sentencesOf(words: Word[]): Sentence[] {
  const out: Sentence[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    out.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map((w) => w.text).join(' ') });
    cur = [];
  };
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && w.start - prev.end >= PAUSE_SECONDS) flush();
    cur.push(w);
    const first = cur[0];
    if (SENTENCE_END.test(w.text) || w.end - first.start >= MAX_SENTENCE_SECONDS || cur.length >= MAX_SENTENCE_WORDS) flush();
  }
  flush();
  return out;
}

/** Fewer than 10 words, or under 3 words a minute: music, a jingle or silence — not speech. */
export function hasSpeech(wordCount: number, seconds: number): boolean {
  if (wordCount < MIN_SPEECH_WORDS) return false;
  return wordCount / Math.max(1, seconds / 60) >= MIN_WORDS_PER_MINUTE;
}
