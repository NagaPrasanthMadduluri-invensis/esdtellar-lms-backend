/**
 * Pictures and narration inside a package, mapped to the unit (slide, page,
 * lesson) that shows or plays them, then read with the vision and speech
 * models (v2 docs/ai-tutor/08 steps 6–7, without running package code).
 *
 *  - Readers name each unit's files (`ScormUnit.media`), found in the tool's
 *    data (Storyline slide files, Rise media fields, Captivate CPM.js, a
 *    page's `<img>` / `<audio>`), resolved to package paths here.
 *  - Pictures are read only for units with no text the tutor can read (the
 *    "pictures only" slides); a unit's narration is read whenever it has no
 *    notes. Small pictures (icons, buttons, under 300 × 300 px) are skipped.
 *  - What comes back is untrusted text: a picture headed like an answer key,
 *    or showing a quiz screen, is left out and counted as a quiz part.
 */
import { imageInfo, PICTURE_EXT } from '../vision/image-info';
import { isAnswerKeyPicture, isBlankNote, isQuizPicture, pictureText } from '../vision/picture-notes';
import type { MediaReader, UnreadWhy } from '../vision/vision.types';
import { dirOf, joinPath, normalisePath, type PackageFiles } from './package-files';
import type { QuizTally } from './scorm-quarantine';
import type { ScormUnit } from './scorm.types';

export const AUDIO_EXT = /\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac|wma)$/i;
/** Pictures smaller than this (pixels) are icons, buttons or decoration. */
export const MIN_PICTURE_PIXELS = 300 * 300;

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:|^\/\//i.test(s);

/** Every string in a value (any depth) that names a picture or sound file. */
export function mediaStrings(v: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 60 || v === null || v === undefined) return out;
  if (typeof v === 'string') {
    const s = v.trim().replace(/[?#].*$/, '');
    if (s.length < 300 && !isUrl(s) && (PICTURE_EXT.test(s) || AUDIO_EXT.test(s)) && !out.includes(s)) out.push(s);
    return out;
  }
  if (Array.isArray(v)) {
    for (const x of v) mediaStrings(x, depth + 1, out);
    return out;
  }
  if (typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) mediaStrings(x, depth + 1, out);
  return out;
}

/**
 * A reference → a file in the package: tried against each base directory in
 * turn, then (when exactly one file has that name) by name alone.
 */
export function resolveMedia(files: PackageFiles, ref: string, bases: string[]): string | null {
  for (const base of bases) {
    const p = files.resolve(joinPath(base, ref));
    if (p) return p;
  }
  const name = (normalisePath(ref).split('/').pop() ?? '').toLowerCase();
  if (!name) return null;
  const same = files.files.filter((f) => (f.split('/').pop() ?? '').toLowerCase() === name);
  return same.length === 1 ? same[0] : null;
}

/** References → `{ images, audio }` package paths (de-duplicated, order kept). */
export function unitMedia(files: PackageFiles, refs: string[], bases: string[]): { images: string[]; audio: string[] } {
  const images: string[] = [];
  const audio: string[] = [];
  for (const ref of refs) {
    const p = resolveMedia(files, ref, bases);
    if (!p) continue;
    if (PICTURE_EXT.test(p) && !images.includes(p)) images.push(p);
    else if (AUDIO_EXT.test(p) && !audio.includes(p)) audio.push(p);
  }
  return { images, audio };
}

/** A page's `<img>` / `<audio>` sources (relative to the page). */
export function pageMedia(files: PackageFiles, page: string, media: { images: string[]; audio: string[] }) {
  return unitMedia(files, [...media.images, ...media.audio], [dirOf(page), '']);
}

export interface MediaLimits {
  maxImageBytes: number;
  maxAudioBytes: number;
}

export interface UnitMediaResult {
  /** Units that gained text from their pictures. */
  picturesRead: number;
  /** Units that gained narration text. */
  narrationRead: number;
  /** Units still without text whose pictures could not be read, and why. */
  unreadPictures: UnreadWhy[];
  /** Narration files not read, and why. */
  unreadNarration: UnreadWhy[];
}

const hasText = (u: ScormUnit) => u.blocks.some((b) => b.text.trim());

/**
 * Read the units' pictures and narration and add their text to the units, in
 * place. Never throws for a file; a model failure leaves the unit as it was.
 */
export async function readUnitMedia(
  units: ScormUnit[],
  files: PackageFiles,
  reader: MediaReader,
  tally: QuizTally,
  limits: MediaLimits,
): Promise<UnitMediaResult> {
  const result: UnitMediaResult = { picturesRead: 0, narrationRead: 0, unreadPictures: [], unreadNarration: [] };
  const pictureUnits = units.filter((u) => !hasText(u) && !u.videoRead && u.media?.images.length);
  const narrationUnits = units.filter((u) => u.media?.audio.length && !u.blocks.some((b) => b.text.startsWith('Notes:')));
  if (!pictureUnits.length && !narrationUnits.length) return result;

  // Pictures: one request per (unit, file); small pictures are not sent.
  const pictureReqs: Array<{ id: string; bytes: Buffer }> = [];
  const unitWhy = new Map<ScormUnit, UnreadWhy>();
  const queued = new Set<string>();
  for (const u of pictureUnits) {
    if (!reader.picturesOn) {
      unitWhy.set(u, 'off');
      continue;
    }
    let sent = 0;
    for (const path of u.media!.images) {
      // A picture shared by several units (a page background, a logo) is sent once.
      if (queued.has(path)) {
        sent++;
        continue;
      }
      const got = await files.binary(path, limits.maxImageBytes);
      if (got === 'too_large' || got === null) {
        if (!unitWhy.has(u)) unitWhy.set(u, got === null ? 'missing' : 'too_large');
        continue;
      }
      const info = imageInfo(got);
      if (info && info.width && info.height && info.width * info.height < MIN_PICTURE_PIXELS) continue;
      pictureReqs.push({ id: path, bytes: got });
      queued.add(path);
      sent++;
    }
    if (!sent && !unitWhy.has(u)) unitWhy.set(u, 'format');
  }
  const pictureOut = pictureReqs.length ? await reader.pictures(pictureReqs) : new Map();
  for (const u of pictureUnits) {
    let gained = false;
    let quiz = false;
    for (const path of u.media!.images) {
      const o = pictureOut.get(path);
      if (!o) continue;
      if (!o.ok) {
        if (!unitWhy.has(u) || unitWhy.get(u) === 'format') unitWhy.set(u, o.why);
        continue;
      }
      if (isBlankNote(o.note)) continue;
      if (isAnswerKeyPicture(o.note) || isQuizPicture(o.note)) {
        quiz = true;
        continue;
      }
      const label = u.kind === 'slide' ? 'Slide picture' : 'Picture';
      u.blocks.push({ text: pictureText(o.note, label), kind: o.note.kind === 'table' ? 'table' : 'paragraph' });
      gained = true;
    }
    if (quiz && !gained) {
      tally.parts++;
      unitWhy.delete(u);
      u.quiz = true;
    }
    if (gained) {
      result.picturesRead++;
      unitWhy.delete(u);
    }
  }
  result.unreadPictures = [...unitWhy.values()];

  // Narration: one request per file (a file shared by two units is read once).
  const audioReqs: Array<{ id: string; bytes: Buffer; name: string }> = [];
  const seen = new Set<string>();
  for (const u of narrationUnits) {
    if (u.quiz) continue;
    for (const path of u.media!.audio) {
      if (seen.has(path)) continue;
      seen.add(path);
      if (!reader.picturesOn) {
        result.unreadNarration.push('off');
        continue;
      }
      const got = await files.binary(path, limits.maxAudioBytes);
      if (got === null) result.unreadNarration.push('missing');
      else if (got === 'too_large') result.unreadNarration.push('too_large');
      else audioReqs.push({ id: path, bytes: got, name: path });
    }
  }
  const heard = audioReqs.length ? await reader.narration(audioReqs) : new Map();
  for (const o of heard.values()) if (!o.ok) result.unreadNarration.push(o.why);
  for (const u of narrationUnits) {
    if (u.quiz) continue;
    const texts = u.media!.audio.map((p) => heard.get(p)).filter((o) => o?.ok && o.text.trim()).map((o) => (o as { text: string }).text.trim());
    if (!texts.length) continue;
    u.blocks.push({ text: `Narration: ${texts.join(' ')}`, kind: 'paragraph' });
    result.narrationRead++;
  }
  return result;
}
