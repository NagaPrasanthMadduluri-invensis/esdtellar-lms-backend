import { citationLabel } from '@/common/tutor-content';

import {
  cmi5Fixture, h5pFixture, h5pInlineFixture, handBuiltFixture, launcherFixture, riseFixture, storylineFixture, tincanFixture,
  type FixturePackage,
} from '../../../../../test/fixtures/scorm-packages';
import { chunkBlocks } from '../chunker';
import { memorySource, PACKAGE_LIMITS } from './package-files';
import { extractScorm, SCORM_REASONS, type ScormExtraction } from './scorm.extractor';

const INFO = { packageId: 41, title: 'Package', entryPoint: null };

const run = (fx: FixturePackage, limits = PACKAGE_LIMITS) => extractScorm(memorySource(fx.files), INFO, limits);

/** Unit labels in order, as citations would show them. */
const labels = (x: ScormExtraction) =>
  [...new Set(x.blocks.map((b) => citationLabel('scorm', b.locator)))];

/** Every chunk the pipeline would store. */
const chunkTexts = (x: ScormExtraction) => chunkBlocks(x.blocks).map((c) => `${c.heading ?? ''}\n${c.text}`);

function expectNoAnswers(x: ScormExtraction, fx: FixturePackage) {
  const all = chunkTexts(x).join('\n').toLowerCase();
  for (const s of fx.forbidden) expect({ leaked: s, found: all.includes(s.toLowerCase()) }).toEqual({ leaked: s, found: false });
}

describe('SCORM package reading (doc 08)', () => {
  it('Rise: lessons in menu order, blocks by family, knowledge checks and the quiz lesson left out', async () => {
    for (const variant of ['runtime-data', 'deserialize'] as const) {
      const fx = riseFixture(variant);
      const x = await run(fx);
      expect(x.tool).toBe('rise');
      expect(labels(x)).toEqual(['Lesson 1: Why privacy matters', 'Lesson 2: Lawful bases']);
      const text = chunkTexts(x).join('\n');
      expect(text).toContain('Personal data is any information about an identifiable person.');
      expect(text).toContain('- Full names\n- Work email addresses');
      expect(text).toContain('[Image: Diagram of data flowing between three teams]');
      expect(text).toContain('Consent must be freely given');
      expect(text).toContain('Decides why personal data is processed.');
      expectNoAnswers(x, fx);
      // knowledge check (1) + scenario with answers (1) + quiz lesson (2 questions)
      expect(x.quarantinedBlocks).toBe(4);
      expect(x.summary).toBe('Read 2 of 3 lessons (Rise).');
      expect(x.partialReasons).toEqual(['1 lesson has no text the tutor can read (pictures, video or narration only).']);
      expect(x.leftOutReason).toBe('Left out 4 quiz questions.');
      expect(x.blocks[0].locator).toEqual({
        package_id: 41, sco_id: 'ITEM-1', sco_title: 'Data protection basics', unit_kind: 'lesson', unit_index: 1,
        unit_title: 'Why privacy matters', tool: 'rise', tool_ref: 'L1',
      });
    }
  });

  it('Storyline: slides in slideMap order, altText and notes, question and results slides dropped', async () => {
    const fx = storylineFixture();
    const x = await run(fx);
    expect(x.tool).toBe('storyline');
    expect(labels(x)).toEqual(['Slide 1: Welcome', 'Slide 2: Escalation steps']);
    const text = chunkTexts(x).join('\n');
    // De-duplicated across states; escapes decoded (é, \').
    expect(text.match(/Welcome to customer escalations/g)).toHaveLength(1);
    expect(text).toContain('Notes: Say hello and explain the café rule.');
    expect(text).toContain("Don't promise refunds.");
    expect(text).toContain('A smiling agent at a desk');
    expectNoAnswers(x, fx);
    expect(x.quarantinedBlocks).toBe(3);
    expect(x.leftOutReason).toBe('Left out 2 quiz questions and 1 other quiz part (quiz pages, forms or results slides).');
    expect(x.summary).toBe('Read 2 of 3 slides (Storyline).');
    expect(x.partialReasons).toEqual(['1 slide has no text the tutor can read (pictures, video or narration only).']);
    expect(x.blocks.find((b) => b.locator.unit_index === 2)!.locator.tool_ref).toBe('5a2');
  });

  it('H5P course presentation: one unit per slide, MultiChoice and Blanks dropped (answers sit inside the text)', async () => {
    for (const fx of [h5pFixture(), h5pInlineFixture()]) {
      const x = await run(fx);
      expect(x.tool).toBe('h5p');
      expect(labels(x)).toEqual(['Slide 1: Fire safety basics', 'Slide 2: Practice', 'Slide 3: Extinguishers']);
      const text = chunkTexts(x).join('\n');
      expect(text).toContain('Know where your nearest exit is.');
      expect(text).toContain('[Image: Floor plan with the fire exits marked]');
      expect(text).toContain('Try these before moving on.');
      expect(text).toContain('Carbon dioxide');
      expect(text).toContain('CO2 extinguishers are for electrical fires.');
      expectNoAnswers(x, fx);
      expect(x.quarantinedBlocks).toBe(3); // MultiChoice 1 + Blanks 2 sentences
      expect(x.summary).toBe('Read 3 of 4 slides (H5P).');
    }
  });

  it('hand-built HTML: pages in manifest order, scripts/hidden/forms/feedback never read, quiz SCO and quiz page dropped', async () => {
    const fx = handBuiltFixture();
    const x = await run(fx);
    expect(x.tool).toBe('html');
    expect(labels(x)).toEqual(['Page 1: Golf basics', 'Page 2: Clubs', 'Page 1: Scoring terms']);
    expect([...new Set(x.blocks.map((b) => b.locator.sco_id))]).toEqual(['basics_item', 'scoring_item']);
    const text = chunkTexts(x).join('\n');
    expect(text).toContain('Golf is played over 18 holes & the lowest score wins.');
    expect(text).toContain('[Image: A golfer teeing off]');
    expect(text).toContain('- Driver for long shots\n- Putter on the green');
    expect(text).toContain('| Birdie | One under par |');
    expectNoAnswers(x, fx);
    // graded SCO + quiz.html + the form + the feedback box
    expect(x.quarantinedBlocks).toBe(4);
    expect(x.summary).toBe('Read 3 of 4 pages (HTML pages).');
    expect(x.partialReasons).toEqual(['1 page has no text the tutor can read (pictures, video or narration only).']);
  });

  it('cmi5: a remote AU is never fetched; the local one is read and the status says what was not', async () => {
    const x = await run(cmi5Fixture());
    expect(labels(x)).toEqual(['Page 1: Daily checks']);
    expect(x.blocks[0].locator.sco_id).toBe('https://example.test/au/intro');
    expect(x.partialReasons).toContain('1 part of this package is on another website and was not read.');

    const remoteOnly = await run(cmi5Fixture({ localAu: false }));
    expect(remoteOnly.blocks).toEqual([]);
    expect(remoteOnly.unsupportedReason).toBe(SCORM_REASONS.remote);
  });

  it('Tin Can: the launch activity is read; interaction activities never are', async () => {
    const fx = tincanFixture();
    const x = await run(fx);
    expect(labels(x)).toEqual(['Page 1: Ladder safety']);
    expectNoAnswers(x, fx);
    expect(x.summary).toBe('Read 1 of 1 page (HTML pages).');
    expect(x.partialReasons).toEqual([]);
  });

  it('a launcher for a hosted course (Elucidat style) is unsupported, with a plain reason', async () => {
    const x = await run(launcherFixture());
    expect(x.tool).toBe('hosted');
    expect(x.blocks).toEqual([]);
    expect(x.unsupportedReason).toBe(SCORM_REASONS.hosted);
  });

  it('a package that is only a quiz is empty, not unsupported', async () => {
    const fx = handBuiltFixture();
    const files = { ...fx.files };
    files['imsmanifest.xml'] = files['imsmanifest.xml']
      .replace(/<item identifier="basics_item"[^]*?<\/item>/, '')
      .replace(/<item identifier="scoring_item"[^]*?<\/item>/, '');
    const x = await run({ files, forbidden: fx.forbidden });
    expect(x.blocks).toEqual([]);
    expect(x.quarantinedBlocks).toBe(1);
    expect(x.emptyReason).toBe(SCORM_REASONS.allQuiz);
  });

  it('a detected tool without a reader falls back to page text and says so', async () => {
    const fx = handBuiltFixture();
    const x = await run({ files: { ...fx.files, 'assets/js/CPM.js': 'cp.model = {}' }, forbidden: fx.forbidden });
    expect(x.tool).toBe('captivate');
    expect(x.partialReasons[0]).toBe("There is no Captivate reader yet, so only the text on the package's web pages was read.");
    expect(x.summary).toBe('Read 3 of 4 pages (Captivate).');
  });

  it('unparseable tool data falls back to the generic reader instead of guessing', async () => {
    const fx = storylineFixture();
    // A variable is never evaluated; broken JSON is never guessed at.
    for (const data of ['window.globalProvideData("data", someVariable);', "window.globalProvideData('data', '{not json');"]) {
      const x = await run({ files: { ...fx.files, 'html5/data/js/data.js': data }, forbidden: fx.forbidden });
      expect(x.tool).toBe('storyline');
      // Its web pages are only a player shell: nothing to read, and the reason says why.
      expect(x.blocks).toEqual([]);
      expect(x.unsupportedReason).toBe("This looks like a Storyline package, but the tutor couldn't read its course data.");
    }
  });

  it('a tool reader that fails hands its pages to the generic reader and says so', async () => {
    const fx = storylineFixture();
    const files = { ...fx.files, 'html5/data/js/data.js': "globalProvideData('data', 'x');", 'story.html': '<html><body><h1>Escalations</h1><p>Read the policy.</p></body></html>' };
    const x = await run({ files, forbidden: fx.forbidden });
    expect(x.partialReasons[0]).toBe("The Storyline course data couldn't be read, so only the text on the package's web pages was read.");
    expect(labels(x)).toEqual(['Page 2: Escalations']);
    expectNoAnswers(x, fx);
  });

  it('limits hold: files and bytes read are capped, and the read says it is partial', async () => {
    const fx = handBuiltFixture();
    const few = await run(fx, { ...PACKAGE_LIMITS, maxFiles: 3 });
    expect(few.partialReasons).toContain(SCORM_REASONS.limit);
    const small = await run(fx, { ...PACKAGE_LIMITS, maxPageBytes: 300 });
    expect(small.partialReasons).toContain('2 files were too large to read.');
    const none = await run(fx, { ...PACKAGE_LIMITS, maxPageBytes: 10 });
    expect(none.unsupportedReason).toBe(`${SCORM_REASONS.noText} 4 files were too large to read.`);
  });

  it('hashes the bytes it read, so the same package gives the same hash', async () => {
    const a = await run(storylineFixture());
    const b = await run(storylineFixture());
    expect(a.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.contentHash).toBe(b.contentHash);
  });
});
