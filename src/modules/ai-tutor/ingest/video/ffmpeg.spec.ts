import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cutParts, FfmpegMissingError, MediaOpenError, probe, singlePass } from './ffmpeg';

/** The real binary, when this machine has one (FFMPEG_PATH or on PATH); else these tests skip. */
function findFfmpeg(): string | null {
  const candidate = process.env.FFMPEG_PATH || 'ffmpeg';
  try {
    execFileSync(candidate, ['-version'], { stdio: 'ignore' });
    return candidate;
  } catch {
    return null;
  }
}

const FF = findFfmpeg();
const maybe = FF ? describe : describe.skip;

maybe('ffmpeg pass (real binary)', () => {
  let dir: string;
  let video: string;
  let silent: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ffmpeg-spec-'));
    video = join(dir, 'v.mp4');
    silent = join(dir, 's.mp4');
    // Four 10 s "slides" (flat colours) with a tone under them; and a silent copy.
    const slides = 'color=c=0x223366:s=320x180:d=10[a];color=c=0x663322:s=320x180:d=10[b];'
      + 'color=c=0x226633:s=320x180:d=10[c];color=c=0x999999:s=320x180:d=10[d];[a][b][c][d]concat=n=4:v=1:a=0';
    execFileSync(FF!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', slides, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=40',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video]);
    execFileSync(FF!, ['-v', 'error', '-y', '-i', video, '-an', '-c:v', 'copy', silent]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('probes duration and streams', async () => {
    const p = await probe(FF!, video);
    expect(p.hasAudio).toBe(true);
    expect(p.hasVideo).toBe(true);
    expect(p.durationSeconds).toBeGreaterThan(39);
    expect(p.durationSeconds).toBeLessThan(41);
    expect((await probe(FF!, silent)).hasAudio).toBe(false);
  });

  it('one pass: keyframes at each slide change, the sound track, other JPEGs deleted; then overlapping parts', async () => {
    const work = mkdtempSync(join(dir, 'w-'));
    const r = await singlePass({ ffmpegPath: FF!, input: video, workDir: work, maxSeconds: 3600, durationSeconds: 40,
      hasAudio: true, hasVideo: true, threads: 2, timeoutMs: 60_000 });
    expect(r.frames.map((f) => f.t)).toEqual([0, 11, 21, 31]); // the first still second after each change
    expect(r.frameSeconds).toBe(40);
    expect(r.audioPath).toBe(join(work, 'audio.mp3'));
    expect(readdirSync(work).filter((n) => n.endsWith('.jpg')).sort()).toEqual(['f_000000.jpg', 'f_000011.jpg', 'f_000021.jpg', 'f_000031.jpg']);

    const parts = await cutParts({ ffmpegPath: FF!, audioPath: r.audioPath!, workDir: work, readSeconds: 40, partSeconds: 15, overlapSeconds: 5 });
    expect(parts.map((p) => [p.index, p.offset])).toEqual([[0, 0], [1, 15], [2, 30]]);
    for (const p of parts) expect(statSync(p.path).size).toBeGreaterThan(1000);
    const second = await probe(FF!, parts[1].path);
    expect(second.durationSeconds).toBeGreaterThan(19); // 15 s + 5 s overlap
    expect(second.durationSeconds).toBeLessThan(21);
  });

  it('reads only up to the maximum', async () => {
    const work = mkdtempSync(join(dir, 'w-'));
    const r = await singlePass({ ffmpegPath: FF!, input: video, workDir: work, maxSeconds: 15, durationSeconds: 40,
      hasAudio: true, hasVideo: true, threads: 2, timeoutMs: 60_000 });
    expect(r.frames.map((f) => f.t)).toEqual([0, 11]);
    expect(r.frameSeconds).toBe(15);
  });

  it('a damaged file is a MediaOpenError', async () => {
    await expect(probe(FF!, join(dir, 'missing.mp4'))).rejects.toBeInstanceOf(MediaOpenError);
  });
});

describe('ffmpeg missing', () => {
  it('is reported as FfmpegMissingError', async () => {
    await expect(probe('/nonexistent/ffmpeg', 'x.mp4')).rejects.toBeInstanceOf(FfmpegMissingError);
  });
});
