/**
 * The ffmpeg side of reading a video: one probe, then ONE read of the file
 * that writes the whole sound track (mono 16 kHz MP3, 48 kbps) and 1 fps
 * frames — 160×90 grey ones on a pipe for keyframe selection, and 1280 px
 * JPEGs on disk of which only the keyframes are kept (the rest are deleted as
 * the pass goes). Then the MP3 is cut into overlapping parts locally.
 *
 * ffmpeg opens the presigned R2 URL itself: a pipe fails when the MP4's index
 * (`moov`) is at the end, which recorders often do, and seeking per keyframe
 * would re-download the file each time. Measured: 1080p decodes at ~15× real
 * time on 2 threads, ~70 MB of memory; nothing like the 2 GB source is written.
 *
 * The binary comes from config (FFMPEG_PATH), so tests can point at a local
 * build or skip. The URL is never logged (it carries a signature).
 */
import { spawn } from 'node:child_process';
import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { KeyframeSelector, frameCap } from './keyframes';

const GREY_W = 160;
const GREY_H = 90;
const GREY_BYTES = GREY_W * GREY_H;

/** Network options for reading over HTTP(S): ride out drops of up to 30 s. */
const NET = ['-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '30', '-rw_timeout', '30000000'];

/** ffmpeg could not open or decode the file. */
export class MediaOpenError extends Error {}
/** ffmpeg is not installed where config says. */
export class FfmpegMissingError extends Error {}

export interface ProbeResult {
  durationSeconds: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
}

export interface PassResult {
  /** The whole sound track, or null when there is none. */
  audioPath: string | null;
  /** Keyframes kept: time (s) → JPEG path. */
  frames: Array<{ t: number; path: string }>;
  /** Seconds of picture seen (frames at 1 fps), 0 without a picture. */
  frameSeconds: number;
}

const netArgs = (input: string) => (/^https?:\/\//i.test(input) ? NET : []);

interface RunResult {
  code: number | null;
  stderr: string;
}

/** Run ffmpeg; stderr is kept (last 4 KB) with the input URL masked. */
function run(
  ffmpegPath: string,
  args: string[],
  opts: { input?: string; timeoutMs: number; onStdout?: (chunk: Buffer) => void },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', opts.onStdout ? 'pipe' : 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === 'ENOENT') reject(new FfmpegMissingError(`ffmpeg not found at ${ffmpegPath}`));
      else reject(error);
    });
    if (opts.onStdout && child.stdout) child.stdout.on('data', opts.onStdout);
    child.stderr?.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString('utf8')).slice(-4096);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const masked = opts.input ? stderr.split(opts.input).join('<video>') : stderr;
      resolve({ code, stderr: masked.replace(/https?:\/\/\S+/g, '<url>') });
    });
  });
}

/** Duration and streams, from `ffmpeg -i` (no ffprobe needed in the image). */
export async function probe(ffmpegPath: string, input: string, timeoutMs = 120_000): Promise<ProbeResult> {
  const r = await run(ffmpegPath, ['-hide_banner', '-nostdin', ...netArgs(input), '-i', input], { input, timeoutMs });
  if (!/Input #0/.test(r.stderr)) throw new MediaOpenError(lastLine(r.stderr) || 'could not open the file');
  const d = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(r.stderr);
  return {
    durationSeconds: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null,
    hasAudio: /Stream #0:\d+[^\n]*: Audio:/.test(r.stderr),
    // Cover art in an MP3 shows up as an attached picture, not a video.
    hasVideo: /Stream #0:\d+[^\n]*: Video:(?![^\n]*attached pic)/.test(r.stderr),
  };
}

const lastLine = (s: string) => s.trim().split('\n').pop()?.trim() ?? '';

/**
 * The one pass. `maxSeconds` caps what is read; keyframes are chosen as the
 * grey frames arrive and other JPEGs are deleted as the pass goes.
 */
export async function singlePass(opts: {
  ffmpegPath: string;
  input: string;
  workDir: string;
  maxSeconds: number;
  /** For the frame cap (240 an hour). */
  durationSeconds: number;
  hasAudio: boolean;
  hasVideo: boolean;
  threads: number;
  timeoutMs: number;
}): Promise<PassResult> {
  const { workDir } = opts;
  const args = ['-hide_banner', '-nostdin', '-v', 'error', '-threads', String(opts.threads), ...netArgs(opts.input),
    '-t', String(opts.maxSeconds), '-i', opts.input];
  const audioPath = join(workDir, 'audio.mp3');
  if (opts.hasAudio) {
    args.push('-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', '-y', audioPath);
  }
  if (opts.hasVideo) {
    args.push('-map', '0:v:0', '-an', '-vf', `fps=1,scale=${GREY_W}:${GREY_H},format=gray`, '-f', 'rawvideo', 'pipe:1');
    args.push('-map', '0:v:0', '-an', '-vf', "fps=1,scale='min(1280,iw)':-2", '-q:v', '3', '-start_number', '0', '-y',
      join(workDir, 'f_%06d.jpg'));
  }
  if (!opts.hasAudio && !opts.hasVideo) return { audioPath: null, frames: [], frameSeconds: 0 };

  const selector = new KeyframeSelector({ cap: frameCap(Math.min(opts.durationSeconds, opts.maxSeconds)) });
  const kept = new Set<number>();
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let t = 0;
  const jpeg = (sec: number) => join(workDir, `f_${String(sec).padStart(6, '0')}.jpg`);
  const remove = (sec: number) => void unlink(jpeg(sec)).catch(() => undefined);

  const onGrey = (chunk: Buffer) => {
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (pendingBytes < GREY_BYTES) return;
    let buf = Buffer.concat(pending);
    pending.length = 0;
    while (buf.length >= GREY_BYTES) {
      const frame = buf.subarray(0, GREY_BYTES);
      const r = selector.push(t, frame);
      if (r.kept) kept.add(t);
      for (const d of r.dropped) {
        kept.delete(d);
        remove(d);
      }
      // A JPEG a few seconds behind the grey stream is decided: drop it unless kept.
      if (t >= 3 && !kept.has(t - 3)) remove(t - 3);
      t++;
      buf = buf.subarray(GREY_BYTES);
    }
    pending.push(Buffer.from(buf));
    pendingBytes = buf.length;
  };

  const r = await run(opts.ffmpegPath, args, { input: opts.input, timeoutMs: opts.timeoutMs, onStdout: opts.hasVideo ? onGrey : undefined });
  if (r.code !== 0) throw new MediaOpenError(lastLine(r.stderr) || `ffmpeg exited with ${String(r.code)}`);

  const final = new Set(selector.result());
  // Sweep: every JPEG that is not a final keyframe goes.
  for (const name of await readdir(workDir)) {
    const m = /^f_(\d{6})\.jpg$/.exec(name);
    if (m && !final.has(Number(m[1]))) await unlink(join(workDir, name)).catch(() => undefined);
  }
  const frames: PassResult['frames'] = [];
  for (const sec of [...final].sort((a, b) => a - b)) {
    if (await exists(jpeg(sec))) frames.push({ t: sec, path: jpeg(sec) });
  }
  const audio = opts.hasAudio && (await exists(audioPath)) ? audioPath : null;
  return { audioPath: audio, frames, frameSeconds: t };
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).size > 0;
  } catch {
    return false;
  }
}

/** Cut the local MP3 into parts of `partSeconds` + `overlapSeconds` (stream copy, no re-encode). */
export async function cutParts(opts: {
  ffmpegPath: string;
  audioPath: string;
  workDir: string;
  readSeconds: number;
  partSeconds: number;
  overlapSeconds: number;
}): Promise<Array<{ index: number; offset: number; path: string }>> {
  const count = Math.max(1, Math.ceil(opts.readSeconds / opts.partSeconds));
  const out: Array<{ index: number; offset: number; path: string }> = [];
  for (let i = 0; i < count; i++) {
    const offset = i * opts.partSeconds;
    const path = join(opts.workDir, `a_${String(i).padStart(3, '0')}.mp3`);
    const r = await run(opts.ffmpegPath, ['-hide_banner', '-nostdin', '-v', 'error', '-ss', String(offset),
      '-t', String(opts.partSeconds + opts.overlapSeconds), '-i', opts.audioPath, '-c', 'copy', '-y', path], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new MediaOpenError(lastLine(r.stderr) || 'could not cut the sound track');
    out.push({ index: i, offset, path });
  }
  return out;
}

/**
 * One local sound file (a package's narration: mp3, m4a, wav …) → the mono
 * 16 kHz 48 kbps MP3 the speech models are sent, at most `maxSeconds` long.
 * Returns the file's own duration (null when ffmpeg can't tell) and whether
 * it was cut. Throws `MediaOpenError` when it holds no sound.
 */
export async function toSpeechMp3(opts: {
  ffmpegPath: string;
  input: string;
  output: string;
  maxSeconds: number;
  timeoutMs?: number;
}): Promise<{ durationSeconds: number | null; truncated: boolean }> {
  const info = await probe(opts.ffmpegPath, opts.input, opts.timeoutMs ?? 60_000);
  if (!info.hasAudio) throw new MediaOpenError('no sound in the file');
  const r = await run(opts.ffmpegPath, ['-hide_banner', '-nostdin', '-v', 'error', '-i', opts.input, '-t', String(opts.maxSeconds),
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', '-y', opts.output], { timeoutMs: opts.timeoutMs ?? 120_000 });
  if (r.code !== 0) throw new MediaOpenError(lastLine(r.stderr) || 'could not convert the sound');
  return { durationSeconds: info.durationSeconds, truncated: info.durationSeconds !== null && info.durationSeconds > opts.maxSeconds };
}
