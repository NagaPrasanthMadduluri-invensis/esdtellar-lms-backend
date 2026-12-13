import { blobPageFixture, inlineScriptFixture, scriptDataFixture } from '../../../../../test/fixtures/scorm-packages';
import { chunkBlocks } from '../chunker';
import { dataAssignments, parseJsLiteral } from './js-literal';
import { isLoaderPage } from './readers/html.reader';
import { visibleText } from './html-visible';
import { memorySource } from './package-files';
import { extractScorm } from './scorm.extractor';
import { QuizTally } from './scorm-quarantine';
import { readScriptValues } from './script-data';
import { loadPdfJs } from '../extractors/pdfjs-loader';

const INFO = { packageId: 7, title: 'Pkg', entryPoint: 'index.html' };
const leaks = (text: string, forbidden: string[]) => forbidden.filter((s) => text.toLowerCase().includes(s.toLowerCase()));

describe('script-data literals (never run)', () => {
  it('reads object / array literals with bare keys, single quotes, concatenation, trailing commas and comments', () => {
    const src = `window.COURSE = { title: 'A' + "B", n: -2.5, ok: true, list: [1, , 'x',], /* c */ nested: { "k": \`tpl\` }, };`;
    expect(dataAssignments(src)).toEqual([{ name: 'COURSE', value: { title: 'AB', n: -2.5, ok: true, list: [1, 'x'], nested: { k: 'tpl' } } }]);
  });

  it('skips functions, variables, calls, spreads and template expressions without running them', () => {
    const src = 'const X = { a: "kept", f: function () { return "}"; }, g: () => ({ y: 1 }), v: someVar, c: make("q"), ...rest, [k]: 1, t: `${evil}`, m() { return 1 }, b: "also" }';
    expect(dataAssignments(src)[0].value).toEqual({ a: 'kept', b: 'also' });
  });

  it('finds var/let/const, window[...], export default, module.exports, dotted names and JSON.parse strings; ignores comparisons', () => {
    const src = [
      'var A = [1]', "let B = {b:1}", "window['C'] = {c:1}", 'export default {d:1}', 'module.exports = {e:1}', 'App.data = {f:1}',
      "window.G = JSON.parse('{\"g\":1}')", 'if (x == {}) {}', 'const fn = (a) => a',
    ].join('\n');
    expect(dataAssignments(src).map((a) => a.name)).toEqual(['A', 'B', 'C', 'default', 'exports', 'App.data', 'G']);
  });

  it('refuses a cut-off literal', () => {
    expect(parseJsLiteral('{ a: "x", b: [1, 2')).toBeNull();
  });
});

describe('loader pages', () => {
  const page = (body: string, scripts = '<script src="content/course.js"></script>') => `<html><body>${body}${scripts}</body></html>`;
  const check = (html: string) => isLoaderPage(html, visibleText(html).blocks);
  it('names placeholders and script-filled shells; leaves real pages alone', () => {
    expect(check(page('<p>Loading course…</p>'))).toBe('placeholder');
    expect(check(page('<p>Please wait</p>', ''))).toBe('placeholder');
    expect(check(page('<noscript>x</noscript><p>Please enable JavaScript to view this course.</p>', ''))).toBe('placeholder');
    expect(check(page('<h1>Office basics</h1>'))).toBe('short');
    expect(check(page('<h1>Office basics</h1>', '<script src="scormdriver/driver.js"></script>'))).toBeNull();
    expect(check(page('<h1>Loading bay safety</h1><p>Forklifts and people share the loading bay, so keep to the marked walkways at all times.</p>'))).toBeNull();
  });
});

describe('script-data quarantine on the structured data', () => {
  it('drops a graded test whole and counts its questions; practice keeps only its setup', () => {
    const tally = new QuizTally();
    const data = readScriptValues([
      { name: 'QUIZ_BANK', value: { questions: [{ q: 'Q1?', options: ['a', 'b'], correct: 0 }, { q: 'Q2?', options: ['a', 'b'], correct: 1 }] } },
      { name: 'COURSE', value: { screens: [
        { type: 'match', title: 'Pairs', instructions: 'Match each term.', items: [{ label: 'Agenda', match: 'List of topics' }] },
        { type: 'reveal', title: 'Cards', items: [{ label: 'One', body: 'First card body text.' }] },
      ] } },
    ], tally);
    expect(tally.gradedQuestions).toBe(2);
    expect(tally.practice).toBe(1);
    const text = JSON.stringify(data);
    expect(text).toContain('Match each term.');
    expect(text).not.toContain('List of topics');
    expect(text).toContain('One: First card body text.');
    expect(tally.reason()).toBe('Left out the final assessment (2 questions) and practice answers.');
  });

  it('keeps branching outcomes without flags; drops flagged choices and unknown short engine keys', () => {
    const tally = new QuizTally();
    const data = readScriptValues([{ name: 'BRANCHES', value: {
      A: { tag: 'If she waits', text: 'The problem grows over the weekend.', colour: '#ff0000', layoutHint: 'wide' },
      B: { label: 'Act now', isCorrect: true, feedback: 'Correct!' },
      zz: 'short', long: 'An unknown key holding a real sentence of prose is kept by the reader.',
    } }], tally);
    const text = JSON.stringify(data.loose);
    expect(text).toContain('If she waits: The problem grows over the weekend.');
    expect(text).toContain('An unknown key holding a real sentence of prose');
    expect(text).not.toMatch(/Correct!|ff0000|wide|short/);
    expect(tally.practice).toBe(1);
  });
});

describe('script-data packages (reader s5)', () => {
  it('reads COURSE, VIDEOS, captions and a PDF guide, never the quiz, the design document or engine code', async () => {
    const fx = scriptDataFixture();
    const x = await extractScorm(memorySource(fx.files), INFO);
    const pdf = !!loadPdfJs();
    expect(x.tool).toBe('script-data');
    expect(x.partialReasons).toEqual([]);
    expect(x.summary).toBe(pdf ? 'Read 2 modules, 7 screens, 2 video scripts, 1 caption file and 1 guide (PDF) (course data).' : 'Read 2 modules, 7 screens, 2 video scripts and 1 caption file (course data).');
    expect(x.leftOutReason).toBe('Left out the final assessment (3 questions) and practice answers.');
    expect(x.quarantinedBlocks).toBe(3 + 3);
    const all = x.blocks.map((b) => `${b.heading}\n${b.text}`).join('\n');
    expect(leaks(all, fx.forbidden)).toEqual([]);
    expect(all).toContain('Two people are five minutes late. What do you do?');
    expect(all).toContain('One colleague has spoken for ten minutes');
    expect(all).toContain('Purpose: Say why you are meeting. Write one sentence');
    expect(all).toContain('Example: Agree the launch date');

    const loc = (title: string) => x.blocks.find((b) => b.heading === title)!.locator;
    expect(loc('Before the meeting')).toEqual({ package_id: 7, sco_id: 'ITEM-1', sco_title: 'Meeting Manners', unit_kind: 'module', unit_index: 1, unit_title: 'Before the meeting', tool: 'script-data', tool_ref: 'm1' });
    expect(loc('Three things every invite needs')).toEqual(expect.objectContaining({ unit_kind: 'screen', unit_index: 2, tool_ref: 's2' }));
    expect(loc('Well done')).toEqual(expect.objectContaining({ unit_kind: 'screen', unit_index: 8 }));
    expect(x.blocks.some((b) => b.heading === 'Final assessment')).toBe(false);

    // The welcome video's script sits on the screen that plays it, timed by captions/welcome.vtt.
    const welcome = x.blocks.filter((b) => b.heading === 'Welcome to Meeting Manners' && b.locator.media_start_seconds !== undefined);
    // Scene 1 runs 0–50 s (a window of ≥ 45 s), scene 2 from 50 s to the last cue.
    expect([...new Set(welcome.map((b) => `${b.locator.media_start_seconds}-${b.locator.media_end_seconds}`))]).toEqual(['0-50', '50-64']);
    expect(welcome.map((b) => b.text).join('\n')).toContain('Video: Why meetings go wrong');
    expect(welcome.map((b) => b.text).join('\n')).toContain('- No clear purpose');
    // The recap video (no captions) is plain text on its screen.
    const recap = x.blocks.filter((b) => b.heading === 'Key takeaways').map((b) => b.text).join('\n');
    expect(recap).toContain('Video: Meeting habits recap');
    expect(recap).toContain('send the notes the same day');
    // The caption file no script uses is a video of its own.
    expect(x.blocks.find((b) => b.heading === 'Bonus room tips')!.locator).toEqual(expect.objectContaining({ unit_kind: 'video', unit_index: 1, media_start_seconds: 0 }));
    if (pdf) {
      const guide = x.blocks.filter((b) => b.locator.unit_kind === 'guide');
      expect(guide[0].locator).toEqual(expect.objectContaining({ unit_index: 1, unit_title: 'Agenda planner' }));
      expect(guide.some((b) => b.locator.page_number === 2 && b.text.includes('five minutes at the end'))).toBe(true);
    }
  });

  it('a loader page alone is never ready: unsupported, saying why', async () => {
    const fx = scriptDataFixture();
    const files = { 'imsmanifest.xml': fx.files['imsmanifest.xml'], 'index.html': fx.files['index.html'], 'engine/player.js': fx.files['engine/player.js'] };
    const x = await extractScorm(memorySource(files), INFO);
    expect(x.blocks).toEqual([]);
    expect(x.unsupportedReason).toMatch(/only shows a loading message/);
  });

  it('a one-file package: inline-script data read into its page; the check keeps its question only; not a launcher', async () => {
    const fx = inlineScriptFixture();
    const x = await extractScorm(memorySource(fx.files), INFO);
    expect(x.tool).toBe('script-data');
    expect(x.summary).toBe('Read 1 page (course data).');
    const all = x.blocks.map((b) => b.text).join('\n');
    expect(leaks(all, fx.forbidden)).toEqual([]);
    expect(all).toContain('If Ravi says nothing: Staying silent felt easier');
    expect(all).toContain('Filing window: Concerns should be logged within five working days');
    expect(all).toContain('Ravi spots a duplicate claim. What would you do?');
    expect(x.leftOutReason).toBe('Left out practice answers.');
    expect(x.blocks[0].locator).toEqual(expect.objectContaining({ unit_kind: 'page', unit_index: 1, unit_title: 'Speaking up', tool: 'script-data' }));
  });

  it('HTML in script strings becomes visible text; data: URIs never reach a chunk; chunks stay under the cap', async () => {
    const fx = blobPageFixture();
    const x = await extractScorm(memorySource(fx.files), INFO);
    const chunks = chunkBlocks(x.blocks);
    const all = chunks.map((c) => c.text).join('\n');
    expect(leaks(all, fx.forbidden)).toEqual([]);
    expect(all).toContain('Keep shared desks clear at the end of each day, card 3.');
    expect(all).toContain('[Image: Desk 1]');
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(900);
  });
});
