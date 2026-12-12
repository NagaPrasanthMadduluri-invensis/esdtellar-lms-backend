import { frameCap, KeyframeSelector, meanAbsDiff, spread } from './keyframes';

const N = 160 * 90;
const flat = (v: number) => new Uint8Array(N).fill(v);
/** A flat frame with a small moving square (motion between seconds). */
const moving = (t: number) => {
  const f = flat(100);
  const x = (t * 23) % 140;
  for (let y = 10; y < 70; y++) for (let k = 0; k < 20; k++) f[y * 160 + x + k] = 255;
  return f;
};

function run(frames: Uint8Array[], cap = 100): number[] {
  const s = new KeyframeSelector({ cap });
  frames.forEach((f, t) => s.push(t, f));
  return s.result();
}

describe('keyframe selection', () => {
  it('keeps the first frame and the first still second after each change', () => {
    const frames = [...Array(10).fill(flat(50)), ...Array(10).fill(flat(120)), ...Array(10).fill(flat(200))];
    expect(run(frames)).toEqual([0, 11, 21]);
  });

  it('ignores changes below 0.3 (compression noise) and changes within 3 s of the last keyframe', () => {
    const noise = flat(50);
    noise[0] = 51; // mean diff ≈ 0.00007
    expect(run([flat(50), flat(50), noise, noise, noise])).toEqual([0]);
    // A change 2 s after a keyframe waits until 3 s have passed.
    const frames = [flat(10), flat(10), flat(60), flat(60), flat(60), flat(60)];
    expect(run(frames)).toEqual([0, 3]);
  });

  it('during continuous motion forces a frame every 30 s', () => {
    const frames = Array.from({ length: 95 }, (_, t) => moving(t));
    expect(run(frames)).toEqual([0, 30, 60, 90]);
  });

  it('caps at 240 an hour (never fewer than 8), evenly spread', () => {
    expect(frameCap(3600)).toBe(240);
    expect(frameCap(60)).toBe(8);
    expect(frameCap(3 * 3600)).toBe(720);
    expect(spread([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4)).toEqual([0, 3, 6, 9]);
    expect(spread([0, 5], 8)).toEqual([0, 5]);
  });

  it('thins itself while running when it holds twice the cap, and says which frames went', () => {
    const s = new KeyframeSelector({ cap: 2 });
    const dropped: number[] = [];
    for (let t = 0; t < 60; t++) dropped.push(...s.push(t, flat(Math.floor(t / 4) % 2 ? 30 : 200)).dropped);
    const result = s.result();
    expect(result.length).toBeLessThanOrEqual(2);
    expect(dropped.length).toBeGreaterThan(0);
    for (const t of result) expect(dropped).not.toContain(t);
  });

  it('mean absolute difference is on the 0–255 scale', () => {
    expect(meanAbsDiff(flat(10), flat(13))).toBe(3);
  });
});
