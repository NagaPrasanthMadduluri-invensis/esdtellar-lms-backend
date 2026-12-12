/**
 * A finished video read → the tutor's blocks. Pure.
 *
 *  - Speech is merged into 45–90 s windows that end on a sentence end (the
 *    captions reader's `windows()`); each window is one citation unit, locator
 *    exactly `{ start_seconds, end_seconds }` (integers) — the same shape as
 *    captions, so citations, deep links and readiness work unchanged.
 *  - Each keyframe is placed inside the window it falls in, in time order
 *    with the speech: `[On screen at 04:15 · slide]` + the verbatim text, and
 *    `[Picture at 04:15]` + the description. The tutor quotes screen text as
 *    "on screen at 04:15" from those markers.
 *  - Screen text that did not change since the previous keyframe is stored
 *    once; a later frame carries only its changed lines.
 *  - Silent stretches (no speech window near) become screen-only windows of
 *    consecutive keyframes, up to 90 s each.
 *  - Screen text passes the same guards as any other content: invisible
 *    characters removed, a frame headed "Answer key", "Solutions", "Rubric",
 *    "Instructor notes"… is left out and counted, and instruction-like text
 *    is kept but flags its chunk `suspicious` (the chunker does that).
 */
import { windows, type Cue } from '../extractors/captions.extractor';
import type { Block, Extraction } from '../ingest.types';
import { isQuarantineHeading } from '../quarantine';
import { stripInvisible } from '../text-hygiene';
import { hasSpeech } from './transcript';
import { clock, type FrameNote, type VideoRead } from './video.types';

/** A frame this close after a speech window (or before the first) still belongs to it. */
const ATTACH_SLACK_SECONDS = 10;
const SCREEN_WINDOW_MAX_SECONDS = 90;
/** Screen kinds kept whole (never split) by the chunker. */
const ATOMIC_KINDS = new Set(['code', 'terminal']);
const KINDS = new Set(['slide', 'code', 'terminal', 'diagram', 'ui', 'person', 'other']);

export const VIDEO_REASONS = {
  readFromBoth: "Read from the video's speech and screen (no captions needed).",
  readFromSpeech: "Read from the video's speech (no captions needed).",
  readFromRecording: "Read from the recording's speech (no captions needed).",
  noSoundTrack: (n: number) => `This video has no sound track. The tutor read the on-screen text from ${n} ${n === 1 ? 'screen' : 'screens'}.`,
  noSpeech: (n: number) => `Only music or other sound, no speech. The tutor read the on-screen text from ${n} ${n === 1 ? 'screen' : 'screens'}.`,
  nothing: 'There is no speech and no on-screen text in this video for the tutor to read.',
  nothingAudio: 'There is no speech in this recording for the tutor to read.',
  firstHours: (seconds: number) => {
    const h = seconds / 3600;
    return Number.isInteger(h) ? `Read the first ${h} ${h === 1 ? 'hour' : 'hours'}.` : `Read the first ${Math.round(seconds / 60)} minutes.`;
  },
  partsFailed: (failed: number, total: number) => `${failed} of ${total} parts of the sound track couldn't be read; they are tried again tonight.`,
  batchesFailed: "Some screens couldn't be read; they are tried again tonight.",
  leftOut: (n: number) => `Left out ${n} ${n === 1 ? 'screen that looks' : 'screens that look'} like an answer key, solutions, rubric or instructor notes.`,
} as const;

interface Note {
  t: number;
  kind: string;
  /** Lines to store (only the changed ones), already cleaned. */
  lines: string[];
  visual: string;
}

const normLine = (l: string) => l.trim().replace(/\s+/g, ' ').toLowerCase();

/** Clean, quarantine and de-duplicate the frame notes. */
export function screenNotes(frames: FrameNote[]): { notes: Note[]; quarantined: number } {
  const notes: Note[] = [];
  let quarantined = 0;
  let prevLines = new Set<string>();
  let prevVisual = '';
  for (const f of [...frames].sort((a, b) => a.t - b.t)) {
    const lines = stripInvisible(f.text ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => l.replace(/\s+$/, ''))
      .filter((l) => l.trim().length > 0);
    // The frame's title is its first line or two; an answer-key screen is left out whole.
    if (lines.slice(0, 2).some((l) => isQuarantineHeading(l))) {
      quarantined++;
      prevLines = new Set();
      prevVisual = '';
      continue;
    }
    const seen = new Set(lines.map(normLine));
    const changed = lines.filter((l) => !prevLines.has(normLine(l)));
    const visual = stripInvisible(f.visual ?? '').replace(/\s+/g, ' ').trim();
    const newVisual = visual && visual !== prevVisual ? visual : '';
    prevLines = seen;
    prevVisual = visual;
    if (!changed.length && !newVisual) continue;
    notes.push({ t: f.t, kind: KINDS.has(f.kind) ? f.kind : 'other', lines: changed, visual: newVisual });
  }
  return { notes, quarantined };
}

/** The blocks of one note: its screen text and its picture, each with a time marker. */
function noteBlocks(n: Note, locator: Block['locator']): Block[] {
  const out: Block[] = [];
  if (n.lines.length) {
    out.push({
      text: `[On screen at ${clock(n.t)} · ${n.kind}]\n${n.lines.join('\n')}`,
      kind: ATOMIC_KINDS.has(n.kind) ? 'code' : 'paragraph',
      heading: null,
      locator,
    });
  }
  if (n.visual) out.push({ text: `[Picture at ${clock(n.t)}]\n${n.visual}`, kind: 'paragraph', heading: null, locator });
  return out;
}

interface Win {
  start: number;
  end: number;
  sentences: Cue[];
  notes: Note[];
}

/** Speech windows plus screen-only windows, in time order. */
export function videoWindows(sentences: Cue[], notes: Note[], durationSeconds: number): Win[] {
  const speech: Win[] = windows(sentences).map((w) => ({ start: w.start, end: w.end, sentences: [], notes: [] }));
  // Each sentence goes to the window its start falls in.
  let wi = 0;
  for (const s of sentences) {
    while (wi < speech.length - 1 && s.start >= speech[wi + 1].start) wi++;
    if (speech[wi]) speech[wi].sentences.push(s);
  }
  const loose: Note[] = [];
  for (const n of notes) {
    // The last window starting at or before the frame, if the frame is inside it or just after.
    let k = -1;
    for (let i = 0; i < speech.length && speech[i].start <= n.t; i++) k = i;
    if (k >= 0 && n.t <= speech[k].end + ATTACH_SLACK_SECONDS) speech[k].notes.push(n);
    else if (k < 0 && speech.length && speech[0].start - n.t <= ATTACH_SLACK_SECONDS) {
      speech[0].notes.push(n);
      speech[0].start = n.t;
    }
    else loose.push(n);
  }
  // Loose frames: consecutive ones form screen-only windows of up to 90 s.
  const screen: Win[] = [];
  const allTimes = notes.map((n) => n.t);
  const nextTime = (t: number) => {
    const later = [...allTimes.filter((x) => x > t), ...speech.map((w) => w.start).filter((x) => x > t)];
    return Math.min(durationSeconds, ...later);
  };
  for (const n of loose) {
    const cur = screen[screen.length - 1];
    const speechBetween = cur && speech.some((w) => w.start > cur.notes[cur.notes.length - 1].t && w.start < n.t);
    if (cur && !speechBetween && n.t - cur.start < SCREEN_WINDOW_MAX_SECONDS) {
      cur.notes.push(n);
      cur.end = Math.max(cur.end, Math.min(nextTime(n.t), cur.start + SCREEN_WINDOW_MAX_SECONDS));
    } else {
      screen.push({ start: n.t, end: Math.max(n.t + 1, Math.min(nextTime(n.t), n.t + SCREEN_WINDOW_MAX_SECONDS)), sentences: [], notes: [n] });
    }
  }
  for (const w of speech) if (w.notes.length) w.end = Math.max(w.end, w.notes[w.notes.length - 1].t + 1);
  return [...speech, ...screen].sort((a, b) => a.start - b.start);
}

/** The blocks of one window: speech and screen notes interleaved by time. */
function windowBlocks(w: Win): Block[] {
  const locator = { start_seconds: Math.floor(w.start), end_seconds: Math.ceil(w.end) };
  const out: Block[] = [];
  let speech: string[] = [];
  const flush = () => {
    if (speech.length) out.push({ text: speech.join(' '), kind: 'cue', heading: null, locator });
    speech = [];
  };
  const events = [
    ...w.sentences.map((s) => ({ t: s.start, s })),
    ...w.notes.map((n) => ({ t: n.t, n })),
  ].sort((a, b) => a.t - b.t);
  for (const e of events) {
    if ('s' in e && e.s) speech.push(e.s.text);
    else if ('n' in e && e.n) {
      flush();
      out.push(...noteBlocks(e.n, locator));
    }
  }
  flush();
  return out;
}

/** The finished read as blocks, with an honest status. */
export function videoExtraction(read: VideoRead): Extraction {
  const speaking = read.hasAudio && hasSpeech(read.words, read.readSeconds);
  const sentences: Cue[] = speaking ? read.sentences.map((s) => ({ start: s.start, end: s.end, text: s.text })) : [];
  const { notes, quarantined } = screenNotes(read.frames);
  const blocks = videoWindows(sentences, notes, read.readSeconds).flatMap(windowBlocks);
  const screens = notes.filter((n) => n.lines.length || n.visual).length;

  const partial: string[] = [];
  if (read.truncated) partial.push(VIDEO_REASONS.firstHours(read.readSeconds));
  if (read.partsFailed > 0) partial.push(VIDEO_REASONS.partsFailed(read.partsFailed, read.partsTotal));
  if (read.batchesFailed > 0) partial.push(VIDEO_REASONS.batchesFailed);

  let summary: string;
  if (read.media === 'audio') summary = VIDEO_REASONS.readFromRecording;
  else if (!read.hasAudio) {
    summary = VIDEO_REASONS.noSoundTrack(screens);
    if (screens) partial.unshift(summary);
  } else if (!speaking) {
    summary = VIDEO_REASONS.noSpeech(screens);
    if (screens) partial.unshift(summary);
  } else summary = screens ? VIDEO_REASONS.readFromBoth : VIDEO_REASONS.readFromSpeech;

  return {
    blocks,
    quarantinedBlocks: quarantined,
    partialReasons: partial,
    // The no-sound / no-speech sentence is the first partial reason; not repeated as the summary.
    summary: partial[0] === summary ? undefined : summary,
    leftOutReason: quarantined ? VIDEO_REASONS.leftOut(quarantined) : null,
    noTextReason: read.media === 'audio' ? VIDEO_REASONS.nothingAudio : VIDEO_REASONS.nothing,
  };
}
