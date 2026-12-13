import {
  canonicalWord,
  classifyBroadQuestion,
  perChunkTokens,
  sampleAcrossLessons,
  sampleEvenly,
  trimToTokens,
  widerQueryTerms,
  type ChunkMeta,
} from './tutor-overview';

describe('classifyBroadQuestion', () => {
  const lesson = { scope: 'lesson', personal: false };
  const course = { scope: 'course', personal: false };
  const mine = { scope: 'course', personal: true };

  it.each([
    ['summarise this lesson', lesson],
    ['Summarize this video please', lesson],
    ['Can you give me a summary?', lesson],
    ['give me a recap', lesson],
    ['quick recap of this part', lesson],
    ['what are the key points', lesson],
    ['What are the main takeaways?', lesson],
    ['explain this video', lesson],
    ['What is this lesson about?', lesson],
    ["what's this video about", lesson],
    ['tl;dr', lesson],
    ['sum it up for me', lesson],
    ['what is this course about', course],
    ['What does the whole course cover?', course],
    ['Give me an overview of the entire course', course],
    ['recap everything so far', course],
    ['What will I learn in this course?', course],
    ['what did I learn', mine],
    ['What have I learned so far?', mine],
    ['What i learned in this course ?', mine],
    ['Now can you tell what i had leaarned in this course ?', mine],
    ['what did i learn in this lesson', { scope: 'lesson', personal: true }],
  ])('%s → broad', (q, want) => {
    expect(classifyBroadQuestion(q)).toEqual(want);
  });

  it.each([
    ['sumarise this lesson', 'lesson'],
    ['summery of the course', 'course'],
    ['give me an overveiw', 'lesson'],
    ['what are the key ponts', 'lesson'],
    ['what have i leanred', 'course'],
    ['what did i lern in this cours', 'course'],
    ['what is introduction of this course ?', 'course'],
    ['give me the intro of this lesson', 'lesson'],
  ])('tolerates typos: %s', (q, scope) => {
    expect(classifyBroadQuestion(q)?.scope).toBe(scope);
  });

  it.each([
    'How does escalation work?',
    'Summarise the escalation steps',
    'What is the risk owner?',
    'What does the introduction to law say?',
    'What did I learn about escalation?',
    'Explain the second step',
    'explain this',
    'What does this slide say?',
    'Hi',
    'And then?',
    'Which option is right for escalation?',
    'what is a learner',
    'Why isn\'t silence treated as consent?',
    '',
  ])('%s → not broad', (q) => {
    expect(classifyBroadQuestion(q)).toBeNull();
  });

  it('maps spellings to canonical words, only near-misses of long words', () => {
    expect(canonicalWord('leaarned')).toBe('learned');
    expect(canonicalWord('summarize')).toBe('summary');
    expect(canonicalWord('overveiw')).toBe('recap');
    expect(canonicalWord('escalation')).toBe('escalation');
    expect(canonicalWord('abort')).toBe('abort');
  });
});

const meta = (id: number, over: Partial<ChunkMeta> = {}): ChunkMeta => ({
  id, lesson_id: 1, source_id: 1, heading: null, section: null, tokens: 100, ...over,
});

describe('sampleEvenly', () => {
  it('keeps everything when it fits', () => {
    expect(sampleEvenly([meta(1), meta(2)], 5).map((m) => m.id)).toEqual([1, 2]);
  });

  it('spreads picks across the whole lesson, in order', () => {
    const rows = Array.from({ length: 100 }, (_, i) => meta(i + 1));
    const ids = sampleEvenly(rows, 5).map((m) => m.id);
    expect(ids).toEqual([1, 21, 41, 61, 81]);
  });

  it("prefers a section's first chunk inside each stretch", () => {
    const rows = Array.from({ length: 20 }, (_, i) => meta(i + 1, { section: `s${Math.floor((i + 2) / 4)}` }));
    // Sections start at ids 3, 7, 11, 15, 19 (and 1, the first chunk).
    const ids = sampleEvenly(rows, 4).map((m) => m.id);
    expect(ids).toEqual([1, 7, 11, 19]);
  });

  it('a new source counts as a section start', () => {
    const rows = [meta(1), meta(2), meta(3), meta(4, { source_id: 2 }), meta(5, { source_id: 2 }), meta(6, { source_id: 2 })];
    expect(sampleEvenly(rows, 2).map((m) => m.id)).toEqual([1, 4]);
  });
});

describe('sampleAcrossLessons', () => {
  const lessonRows = (lessonId: number, n: number) =>
    Array.from({ length: n }, (_, i) => meta(lessonId * 100 + i, { lesson_id: lessonId }));

  it('gives every readable lesson a fair share, in course order, skipping empty lessons', () => {
    const picked = sampleAcrossLessons([
      { lessonId: 1, chunks: lessonRows(1, 10) },
      { lessonId: 2, chunks: [] },
      { lessonId: 3, chunks: lessonRows(3, 1) },
      { lessonId: 4, chunks: lessonRows(4, 10) },
    ], 7);
    expect(picked.map((m) => m.lesson_id)).toEqual([1, 1, 1, 3, 4, 4, 4]);
  });

  it('with more lessons than slots, samples lessons evenly (one chunk each)', () => {
    const lessons = Array.from({ length: 10 }, (_, i) => ({ lessonId: i + 1, chunks: lessonRows(i + 1, 3) }));
    expect(sampleAcrossLessons(lessons, 5).map((m) => m.lesson_id)).toEqual([1, 3, 5, 7, 9]);
  });
});

describe('budget helpers', () => {
  it('splits the budget across chunks, within bounds', () => {
    expect(perChunkTokens(10, 6000)).toBe(600);
    expect(perChunkTokens(16, 6000)).toBe(375);
    expect(perChunkTokens(0, 6000)).toBe(0);
  });

  it('trims at a sentence end and marks the cut', () => {
    const text = 'One sentence here. Another sentence follows it. '.repeat(20);
    const out = trimToTokens(text, 20);
    expect(out.length).toBeLessThanOrEqual(82);
    expect(out).toMatch(/\. …$/);
    expect(trimToTokens('short', 20)).toBe('short');
  });
});

describe('widerQueryTerms', () => {
  it('ORs content words and adds prefixes for long words; only safe characters', () => {
    expect(widerQueryTerms('What is escalating?')).toBe('escalating | escal:*');
    expect(widerQueryTerms('what is this')).toBe('');
    expect(widerQueryTerms("x'); DROP TABLE users; --")).toBe('drop | table | users');
  });
});
