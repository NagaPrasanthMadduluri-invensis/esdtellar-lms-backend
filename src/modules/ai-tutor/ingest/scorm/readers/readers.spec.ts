import { jsSingleQuoted } from '../../../../../../test/fixtures/scorm-packages';
import type { ManifestSco } from '../manifest';
import { memorySource, PackageFiles } from '../package-files';
import { QuizTally } from '../scorm-quarantine';
import { readH5p } from './h5p.reader';
import { readHtml } from './html.reader';
import { findRiseCourse, readRise } from './rise.reader';
import { readStoryline } from './storyline.reader';

const SCO: ManifestSco = { scoId: 'S1', title: 'Course', href: 'index.html', remote: false, files: [], masteryScore: null };

async function ctx(files: Record<string, string>, sco: Partial<ManifestSco> = {}) {
  return { files: await PackageFiles.open(memorySource(files)), sco: { ...SCO, ...sco }, tally: new QuizTally() };
}
const texts = (units: { blocks: { text: string }[] }[]) => units.flatMap((u) => u.blocks.map((b) => b.text)).join('\n');

describe('Rise reader', () => {
  const course = { course: { lessons: [{ id: 'a', type: 'blocks', title: 'Only lesson', items: [{ family: 'text', items: [{ paragraph: '<p>Hello</p>' }] }] }] } };
  const b64 = Buffer.from(JSON.stringify(course)).toString('base64');

  it('reads und.js (__resolveJsonp)', async () => {
    const c = await ctx({ 'scormcontent/locales/und.js': `window.__resolveJsonp("course:und", "${b64}")` });
    const out = await readRise(c);
    expect(out.found).toBe(true);
    expect(out.units.map((u) => [u.kind, u.index, u.title])).toEqual([['lesson', 1, 'Only lesson']]);
    expect(texts(out.units)).toBe('Hello');
  });

  it('is not found without a course (no guessing)', async () => {
    expect(findRiseCourse([`__jsonp("x", "${Buffer.from('{"nothing":1}').toString('base64')}")`])).toBeNull();
    expect((await readRise(await ctx({ 'scormcontent/index.html': '<p>no data</p>' }))).found).toBe(false);
  });

  it('a lesson titled like a quiz that holds answers is dropped whole', async () => {
    const quizish = { course: { lessons: [{ type: 'blocks', title: 'Knowledge check', items: [{ family: 'text', items: [{ paragraph: 'Q', correct: true }] }, { family: 'text', items: [{ paragraph: 'R', isCorrect: false }] }] }] } };
    const c = await ctx({ 'scormcontent/lib/runtime-data.js': `__jsonp("d", ${JSON.stringify(JSON.stringify(quizish))})` });
    const out = await readRise(c);
    expect(out.units).toEqual([]);
    expect(c.tally.questions).toBe(2);
  });
});

describe('Storyline reader', () => {
  const provide = (kind: string, obj: object) => `globalProvideData('${kind}', ${jsSingleQuoted(JSON.stringify(obj))});`;

  it('drops question-kind and quiz-titled slides, reads slideNotes, reports a slide whose file is missing', async () => {
    const data = { scenes: [{ id: 'S', title: 'Main', slides: [
      { id: 'a', title: 'Intro' }, { id: 'b', title: 'Pick one', kind: 'question' }, { id: 'c', title: 'Final quiz' },
      { id: 'd', title: 'Missing file' }, { id: 'e', title: 'Survey', lmsId: 'Likert_1' },
    ] }] };
    const c = await ctx({
      'html5/data/js/data.js': provide('data', data),
      'html5/data/js/a.js': provide('slide', { objects: [{ altText: 'Hello there' }], slideNotes: 'Speak slowly' }),
      'html5/data/js/b.js': provide('slide', { objects: [{ altText: 'Never read' }] }),
    });
    const out = await readStoryline(c);
    expect(out.units.map((u) => [u.index, u.title])).toEqual([[1, 'Intro'], [4, 'Missing file']]);
    expect(texts(out.units)).toBe('Hello there\nNotes: Speak slowly');
    expect(c.tally.questions).toBe(2);
    expect(c.tally.parts).toBe(1);
    expect(out.partialReasons).toEqual(["1 slide's data could not be read."]);
  });
});

describe('H5P reader', () => {
  it('interactive book: one page per chapter; a question inside a chapter does not drop the chapter', async () => {
    const content = { chapters: [
      { library: 'H5P.Column 1.13', metadata: { title: 'Getting started' }, params: { content: [
        { content: { library: 'H5P.AdvancedText 1.1', params: { text: '<p>Welcome aboard.</p>' } } },
        { content: { library: 'H5P.QuestionSet 1.20', params: { questions: [{ library: 'H5P.TrueFalse 1.8', params: { correct: 'true' } }, {}, {}] } } },
        { content: { library: 'H5P.Dialogcards 1.9', params: { dialogs: [{ text: '<p>Hazard</p>', answer: '<p>Something that can cause harm</p>' }] } } },
        { content: { library: 'H5P.Timeline 1.1', params: { timeline: {} } } },
      ] } },
      { library: 'H5P.Column 1.13', metadata: { title: 'Wrap up' }, params: { content: [] } },
    ] };
    const c = await ctx({ 'h5p.json': JSON.stringify({ title: 'Book', mainLibrary: 'H5P.InteractiveBook' }), 'content/content.json': JSON.stringify(content) });
    const out = await readH5p(c);
    expect(out.units.map((u) => [u.kind, u.index, u.title])).toEqual([['page', 1, 'Getting started'], ['page', 2, 'Wrap up']]);
    expect(texts(out.units)).toBe('Welcome aboard.\nHazard — Something that can cause harm');
    expect(c.tally.questions).toBe(3);
    expect(out.partialReasons).toEqual(["Some H5P parts are of a kind the tutor can't read yet (H5P.Timeline)."]);
  });

  it('a lone question content is counted, not a page', async () => {
    const c = await ctx({ 'h5p.json': JSON.stringify({ mainLibrary: 'H5P.MultiChoice' }), 'content/content.json': JSON.stringify({ question: 'Q?', answers: [] }) });
    const out = await readH5p(c);
    expect(out.units).toEqual([]);
    expect(c.tally.questions).toBe(1);
  });
});

describe('generic HTML reader', () => {
  it('launch page first, then listed pages; scripts are not pages; a missing page is reported', async () => {
    const c = await ctx(
      { 'index.html': '<h1>Start</h1>', 'two.html': '<h2>Two</h2><p>More</p>', 'quiz-1.html': '<p>Q</p>' },
      { files: ['two.html', 'app.js', 'gone.html', 'quiz-1.html', 'index.html'] },
    );
    const out = await readHtml(c);
    expect(out.units.map((u) => [u.index, u.title])).toEqual([[1, 'Start'], [2, 'Two']]);
    expect(out.partialReasons).toEqual(['1 page the package lists is missing from it.']);
    expect(c.tally.parts).toBe(1);
  });
});
