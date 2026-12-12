import { cleanCueText, extractCaptions, parseTimestamp, parseVtt } from './captions.extractor';

function vtt(cues: [number, number, string][]): string {
  const ts = (s: number) => {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = (s % 60).toFixed(3).padStart(6, '0');
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec}`;
  };
  return 'WEBVTT\n\nNOTE a comment\nspanning lines\n\n' + cues.map(([a, b, t], i) => `${i + 1}\n${ts(a)} --> ${ts(b)} align:start\n${t}`).join('\n\n') + '\n';
}

describe('captions extractor', () => {
  it('parses timestamps with and without hours', () => {
    expect(parseTimestamp('01:02.500')).toBe(62.5);
    expect(parseTimestamp('1:00:01.000')).toBe(3601);
    expect(parseTimestamp('00:00:05,250')).toBe(5.25);
  });

  it('strips cue tags, speaker markup and sound labels', () => {
    expect(cleanCueText('<v Dr. Ann>Hello <i>there</i></v> <00:00:01.000><c.yellow>friend</c>')).toBe('Hello there friend');
    expect(cleanCueText('[Music] - Welcome &amp; hi')).toBe('Welcome & hi');
    expect(cleanCueText('JOHN: Good morning (applause)')).toBe('Good morning');
  });

  it('skips NOTE blocks and parses cues', () => {
    const cues = parseVtt(vtt([[0, 4, 'One.'], [4, 8, 'Two.']]));
    expect(cues).toEqual([{ start: 0, end: 4, text: 'One.' }, { start: 4, end: 8, text: 'Two.' }]);
  });

  it('merges cues into 45–90 s windows ending on a sentence', () => {
    const cues: [number, number, string][] = [];
    for (let t = 0; t < 300; t += 5) cues.push([t, t + 5, t % 20 === 15 ? `Sentence ends at ${t + 5}.` : `words at ${t}`]);
    const { blocks } = extractCaptions(vtt(cues));
    expect(blocks.length).toBeGreaterThan(2);
    for (const b of blocks) {
      const { start_seconds: s, end_seconds: e } = b.locator as { start_seconds: number; end_seconds: number };
      expect(Number.isInteger(s) && Number.isInteger(e)).toBe(true);
      expect(e - s).toBeLessThanOrEqual(105);
    }
    for (const b of blocks.slice(0, -1)) {
      const { start_seconds: s, end_seconds: e } = b.locator as { start_seconds: number; end_seconds: number };
      expect(e - s).toBeGreaterThanOrEqual(45);
      expect(b.text).toMatch(/\.$/);
    }
    expect(blocks[0].locator).toEqual({ start_seconds: 0, end_seconds: 60 });
  });

  it('forces a window at 90 s when no sentence ends', () => {
    const cues: [number, number, string][] = [];
    for (let t = 0; t < 200; t += 10) cues.push([t, t + 10, `no stop ${t}`]);
    const { blocks } = extractCaptions(vtt(cues));
    expect(blocks[0].locator).toEqual({ start_seconds: 0, end_seconds: 90 });
  });

  it('drops roll-up repeats', () => {
    const cues = extractCaptions(vtt([[0, 2, 'Hello'], [2, 4, 'Hello'], [4, 6, 'Hello world.']]));
    expect(cues.blocks[0].text).toBe('Hello world.');
  });
});
