/**
 * Spoken text from WebVTT captions (v2 docs/ai-tutor/02 §3). Pure.
 *
 * What is stored is always WebVTT (`captions.util.ts` converts SRT on upload).
 * Cues are merged into ~45–90 s windows that end on a sentence end; each window
 * is one citation unit `{ start_seconds, end_seconds }` (integers) → "[04:15]".
 *
 * Cue markup is removed: voice/speaker spans (<v Name>), classes, styling,
 * ruby, inline timestamps; sound labels like "[Music]"; and the repeated
 * lines of roll-up captions.
 */
import type { Block, Extraction } from '../ingest.types';
import { stripInvisible } from '../text-hygiene';
import { decodeEntities } from './html-text';

export interface Cue {
  start: number;
  end: number;
  text: string;
}

export const WINDOW_MIN_SECONDS = 45;
export const WINDOW_MAX_SECONDS = 90;

const TIMING = /^\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)/;

export function parseTimestamp(ts: string): number {
  const [hms, frac = '0'] = ts.replace(',', '.').split('.');
  const parts = hms.split(':').map(Number);
  while (parts.length < 3) parts.unshift(0);
  const [h, m, s] = parts;
  return h * 3600 + m * 60 + s + Number(`0.${frac}`);
}

/** Remove cue tags and speaker markup; keep the words. */
export function cleanCueText(raw: string): string {
  return stripInvisible(
    decodeEntities(
      raw
        .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}>/g, ' ') // inline timestamps
        .replace(/<rt>[\s\S]*?<\/rt>/gi, '') // ruby annotations
        .replace(/<\/?[a-z][^>]*>/gi, ''), // <v Name>, <c.x>, <i>, <b>, <u>, <lang>, <ruby>
    ),
  )
    .replace(/\[[^\]\n]{1,30}\]/g, ' ') // [Music], [Laughter]
    .replace(/\((?:music|applause|laughter|laughs|inaudible|silence|background noise|crosstalk)\)/gi, ' ')
    .replace(/^\s*[-–]\s*/gm, '') // dialogue dashes
    .replace(/^\s*[A-Z][A-Z .'-]{1,30}:\s+/gm, '') // "SPEAKER:" prefixes
    .replace(/♪+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseVtt(vtt: string): Cue[] {
  const lines = vtt.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const cues: Cue[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // NOTE / STYLE / REGION blocks run to the next blank line.
    if (/^(NOTE|STYLE|REGION)\b/.test(line)) {
      while (i < lines.length && lines[i].trim() !== '') i++;
      continue;
    }
    const t = TIMING.exec(line);
    if (!t) {
      i++;
      continue;
    }
    const start = parseTimestamp(t[1]);
    const end = parseTimestamp(t[2]);
    const text: string[] = [];
    i++;
    while (i < lines.length && lines[i].trim() !== '') {
      if (TIMING.test(lines[i])) break;
      text.push(lines[i]);
      i++;
    }
    const clean = cleanCueText(text.join('\n'));
    if (clean) cues.push({ start, end: Math.max(end, start), text: clean });
  }
  return cues;
}

/** Drop text a roll-up caption repeats from the previous cue. */
function dedupe(cues: Cue[]): Cue[] {
  const out: Cue[] = [];
  for (const c of cues) {
    const prev = out[out.length - 1];
    if (prev && c.text === prev.text) {
      prev.end = Math.max(prev.end, c.end);
      continue;
    }
    let text = c.text;
    if (prev && text.startsWith(prev.text + ' ')) text = text.slice(prev.text.length + 1);
    out.push({ ...c, text });
  }
  return out;
}

const SENTENCE_END = /[.!?…]["'”’)\]]*$/;

/** Merge cues into windows of 45–90 s that end on a sentence end. */
export function windows(input: Cue[]): Cue[] {
  const cues = dedupe(input);
  const out: Cue[] = [];
  let cur: Cue | null = null;
  for (const c of cues) {
    if (cur && c.end - cur.start > WINDOW_MAX_SECONDS) {
      out.push(cur);
      cur = null;
    }
    cur = cur ? { start: cur.start, end: c.end, text: `${cur.text} ${c.text}` } : { ...c };
    if (cur.end - cur.start >= WINDOW_MIN_SECONDS && SENTENCE_END.test(c.text)) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) {
    // A short tail joins the window before it rather than standing alone.
    const prev = out[out.length - 1];
    if (prev && cur.end - cur.start < 15) {
      prev.end = cur.end;
      prev.text = `${prev.text} ${cur.text}`;
    } else out.push(cur);
  }
  return out;
}

export function extractCaptions(vtt: string): Extraction {
  const blocks: Block[] = windows(parseVtt(vtt)).map((w) => ({
    text: w.text,
    kind: 'cue',
    heading: null,
    locator: { start_seconds: Math.floor(w.start), end_seconds: Math.ceil(w.end) },
  }));
  return { blocks, quarantinedBlocks: 0, partialReasons: [] };
}
