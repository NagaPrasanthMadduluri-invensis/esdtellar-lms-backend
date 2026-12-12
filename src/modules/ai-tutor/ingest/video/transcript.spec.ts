import { checkTranscription, hasSpeech, punctuate, sentencesOf, stitch } from './transcript';
import type { Word } from './video.types';

/** A Scribe-shaped reply: bare words with times, punctuation only in `text`. */
function reply(text: string, from = 1, step = 0.5, extra: object[] = []) {
  const words = text.split(' ').map((w, i) => ({ word: w.replace(/[.,!?]/g, ''), type: 'word', start: from + i * step, end: from + i * step + 0.4 }));
  return { text, words: [...words, ...extra], usage: { seconds: 60, cost: 0.004 } };
}

describe('checkTranscription', () => {
  it('takes words with times and gives them the punctuation of the text', () => {
    const r = checkTranscription(reply('Wear gloves. Then call the lead!'), 60);
    expect(r).toEqual({ ok: true, words: expect.any(Array) });
    if (!r.ok) return;
    expect(r.words.map((w) => w.text)).toEqual(['Wear', 'gloves.', 'Then', 'call', 'the', 'lead!']);
    expect(r.words[0]).toEqual({ text: 'Wear', start: 1, end: 1.4 });
  });

  it('drops sound events and spacing; silence or music alone is fine (no words)', () => {
    const music = { text: '[outro jingle]', words: [{ word: '[outro jingle]', type: 'audio_event', start: 0, end: 55 }] };
    expect(checkTranscription(music, 60)).toEqual({ ok: true, words: [] });
    expect(checkTranscription({ text: '', words: [] }, 60)).toEqual({ ok: true, words: [] });
    const spaced = reply('Hello there.', 1, 0.5, [{ word: ' ', type: 'spacing', start: 1.4, end: 1.5 }]);
    expect(checkTranscription(spaced, 60)).toEqual({ ok: true, words: [expect.objectContaining({ text: 'Hello' }), expect.objectContaining({ text: 'there.' })] });
  });

  it('rejects replies that hosts have really sent with HTTP 200', () => {
    // Text but no word timings (nemotron via Morph).
    expect(checkTranscription({ text: 'Some speech here.', words: [] }, 60)).toEqual({ ok: false, why: 'text without word timings' });
    // 11 % of the words missing (qwen via another host).
    const many = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ');
    const short = reply(many);
    short.words = short.words.slice(0, 44);
    expect(checkTranscription(short, 60).ok).toBe(false);
    // Words bunched into one minute.
    const bunched = reply(Array.from({ length: 260 }, (_, i) => `w${i}`).join(' '), 0, 0.2);
    expect(checkTranscription(bunched, 600)).toEqual({ ok: false, why: 'too many words in one minute' });
    // Words after the end of the audio sent.
    expect(checkTranscription(reply('late words here', 70), 60)).toEqual({ ok: false, why: 'words after the end of the audio' });
    expect(checkTranscription(null, 60).ok).toBe(false);
    expect(checkTranscription('nope', 60).ok).toBe(false);
  });

  it('keeps Latin-script terms and Devanagari as given (no transliteration)', () => {
    const r = checkTranscription(reply('डैशबोर्ड नहीं, dashboard खोलें।'), 60);
    expect(r.ok && r.words.map((w) => w.text)).toEqual(['डैशबोर्ड', 'नहीं,', 'dashboard', 'खोलें।']);
  });
});

describe('punctuate', () => {
  it('resynchronises after a word the text spells differently', () => {
    const words: Word[] = ['so', 'the', 'programme', 'starts', 'now'].map((t, i) => ({ text: t, start: i, end: i + 0.5 }));
    expect(punctuate(words, 'So the program starts now.').map((w) => w.text)).toEqual(['So', 'the', 'programme', 'starts', 'now.']);
  });
});

describe('stitch', () => {
  const w = (text: string, start: number): Word => ({ text, start, end: start + 0.4 });

  it('cuts each seam in the middle of the overlap by word midpoint: nothing lost, nothing twice', () => {
    // Parts of 600 s with 15 s overlap: part 1 starts at 600; the seam is at 607.5.
    const part0 = [w('a', 10), w('b', 599), w('c', 603), w('d', 607.0), w('e', 608), w('f', 612)];
    // Part 1 heard the same overlap words, relative to 600.
    const part1 = [w('c', 3), w('d', 7.0), w('e', 8), w('f', 12), w('g', 300)];
    const out = stitch([{ index: 1, offset: 600, words: part1 }, { index: 0, offset: 0, words: part0 }], 600, 15);
    expect(out.map((x) => x.text)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(out.find((x) => x.text === 'g')!.start).toBe(900);
    // d (midpoint 607.2) came from part 0, e (608.2) from part 1.
    expect(out.find((x) => x.text === 'd')).toEqual({ text: 'd', start: 607, end: 607.4 });
  });

  it('a missing part leaves a gap, never a duplicate', () => {
    const out = stitch([{ index: 0, offset: 0, words: [w('a', 1)] }, { index: 2, offset: 1200, words: [w('z', 5)] }], 600, 15);
    expect(out.map((x) => [x.text, x.start])).toEqual([['a', 1], ['z', 1205]]);
  });
});

describe('sentencesOf', () => {
  it('ends sentences at punctuation (incl. the Hindi danda), long pauses and a length cap', () => {
    const words: Word[] = [
      { text: 'Wear', start: 0, end: 0.3 }, { text: 'gloves.', start: 0.4, end: 0.8 },
      { text: 'Call', start: 1, end: 1.2 }, { text: 'now', start: 1.3, end: 1.5 },
      { text: 'Then', start: 5, end: 5.2 }, { text: 'रुकें।', start: 5.3, end: 5.6 },
    ];
    expect(sentencesOf(words)).toEqual([
      { start: 0, end: 0.8, text: 'Wear gloves.' },
      { start: 1, end: 1.5, text: 'Call now' },
      { start: 5, end: 5.6, text: 'Then रुकें।' },
    ]);
    const run = Array.from({ length: 200 }, (_, i) => ({ text: `w${i}`, start: i * 0.3, end: i * 0.3 + 0.2 }));
    expect(sentencesOf(run).every((s) => s.end - s.start <= 30.5)).toBe(true);
  });
});

describe('hasSpeech', () => {
  it('needs 10 words and 3 words a minute', () => {
    expect(hasSpeech(9, 60)).toBe(false);
    expect(hasSpeech(12, 60)).toBe(true);
    expect(hasSpeech(12, 600)).toBe(false); // 1.2 a minute: a jingle's words
  });
});
