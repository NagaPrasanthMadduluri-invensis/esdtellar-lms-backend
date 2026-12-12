/**
 * Keyframe selection from 1 fps, 160×90 grey frames. Pure.
 *
 * The rule measured on the research videos (98/98 slide changes, no extra
 * frames; ffmpeg's own `scene` score found 15/98): keep a frame when its mean
 * absolute pixel difference from the last KEPT frame is above 0.3 (0–255
 * scale), the picture is still (differs from the frame one second before by
 * at most 0.5), and at least 3 s have passed since the last keyframe. During
 * continuous motion (a webcam, a demo) a frame is forced every 30 s, since the
 * stillness rule alone would keep nothing. The first frame is always kept.
 *
 * At most 240 frames an hour survive (evenly spread). To bound the disk the
 * caller uses while the pass runs, the selector thins itself when it holds
 * twice that: every other keyframe goes and the minimum gap doubles.
 */
import { FRAMES_PER_HOUR } from './video.types';

export interface KeyframeOptions {
  /** Change from the last kept frame that makes a new keyframe. */
  changeThreshold: number;
  /** Change from the previous second above which the picture is moving. */
  motionThreshold: number;
  minGapSeconds: number;
  /** During motion, a frame is forced this often. */
  forceEverySeconds: number;
  /** The cap for the whole video (see `frameCap`). */
  cap: number;
}

export const KEYFRAME_DEFAULTS: Omit<KeyframeOptions, 'cap'> = {
  changeThreshold: 0.3,
  motionThreshold: 0.5,
  minGapSeconds: 3,
  forceEverySeconds: 30,
};

/** 240 an hour, never fewer than 8. */
export function frameCap(durationSeconds: number, perHour = FRAMES_PER_HOUR): number {
  return Math.max(8, Math.floor((perHour * Math.max(0, durationSeconds)) / 3600));
}

/** Mean absolute difference of two equal-length grey images. */
export function meanAbsDiff(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum / n;
}

/** Evenly spread subset of `times` of at most `cap`, always keeping the first. */
export function spread(times: number[], cap: number): number[] {
  if (times.length <= cap) return [...times];
  if (cap <= 1) return times.slice(0, Math.max(0, cap));
  const out = new Set<number>();
  for (let k = 0; k < cap; k++) out.add(times[Math.round((k * (times.length - 1)) / (cap - 1))]);
  return [...out].sort((x, y) => x - y);
}

export class KeyframeSelector {
  private readonly o: KeyframeOptions;
  private minGap: number;
  private last: Uint8Array | null = null;
  private prev: Uint8Array | null = null;
  private readonly keptTimes: number[] = [];

  constructor(options: Partial<KeyframeOptions> & { cap: number }) {
    this.o = { ...KEYFRAME_DEFAULTS, ...options };
    this.minGap = this.o.minGapSeconds;
  }

  /**
   * Feed the frame at second `t` (ascending). Returns whether it was kept and
   * which earlier keyframes were dropped by thinning (their files can go).
   */
  push(t: number, frame: Uint8Array): { kept: boolean; dropped: number[] } {
    const f = Uint8Array.from(frame);
    let kept = false;
    if (this.last === null) {
      kept = true;
    } else {
      const sinceKept = t - this.keptTimes[this.keptTimes.length - 1];
      const moving = this.prev !== null && meanAbsDiff(f, this.prev) > this.o.motionThreshold;
      if (!moving && sinceKept >= this.minGap && meanAbsDiff(f, this.last) > this.o.changeThreshold) kept = true;
      else if (moving && sinceKept >= this.o.forceEverySeconds) kept = true;
    }
    this.prev = f;
    let dropped: number[] = [];
    if (kept) {
      this.last = f;
      this.keptTimes.push(t);
      if (this.keptTimes.length > 2 * this.o.cap) dropped = this.thin();
    }
    return { kept: kept && !dropped.includes(t), dropped };
  }

  private thin(): number[] {
    const keep: number[] = [];
    const drop: number[] = [];
    this.keptTimes.forEach((t, i) => (i % 2 === 0 ? keep : drop).push(t));
    this.keptTimes.splice(0, this.keptTimes.length, ...keep);
    this.minGap *= 2;
    return drop;
  }

  /** The final keyframes, at most `cap`, evenly spread. */
  result(): number[] {
    return spread(this.keptTimes, this.o.cap);
  }
}
