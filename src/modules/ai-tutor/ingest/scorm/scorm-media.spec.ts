import { citationLabel } from '@/common/tutor-content';

import { pngHeader } from '../../../../../test/fixtures/media-files';
import { handBuiltFixture, storylineFixture } from '../../../../../test/fixtures/scorm-packages';
import type { MediaReader, NarrationOutcome, PictureOutcome, PictureRequest, NarrationRequest } from '../vision/vision.types';
import { captivateDataPath, readCaptivate } from './readers/captivate.reader';
import { memorySource, PACKAGE_LIMITS, PackageFiles } from './package-files';
import { extractScorm } from './scorm.extractor';
import { mediaStrings, resolveMedia, unitMedia } from './unit-media';

const INFO = { packageId: 41, title: 'Package', entryPoint: null };
const LIMITS = { maxImageBytes: 1024 * 1024, maxAudioBytes: 1024 * 1024 };

function fakeReader(opts: {
  on?: boolean;
  picture?: (r: PictureRequest) => PictureOutcome;
  narration?: (r: NarrationRequest) => NarrationOutcome;
} = {}) {
  const pictures: PictureRequest[] = [];
  const sounds: NarrationRequest[] = [];
  const reader: MediaReader = {
    picturesOn: opts.on ?? true,
    pictures: async (items) => {
      pictures.push(...items);
      return new Map(items.map((i) => [i.id, opts.picture?.(i) ?? { ok: true, note: { kind: 'photo', text: 'Team board: 3 open cases', visual: 'Agents at a whiteboard.' } }]));
    },
    narration: async (items) => {
      sounds.push(...items);
      return new Map(items.map((i) => [i.id, opts.narration?.(i) ?? { ok: true, text: 'Here the team reviews open cases each morning.', seconds: 6, truncated: false }]));
    },
  };
  return { reader, pictures, sounds };
}

async function filesOf(map: Record<string, string | Buffer>) {
  return PackageFiles.open(memorySource(map), PACKAGE_LIMITS);
}

describe('unit media helpers', () => {
  it('finds picture and sound file names at any depth, never URLs', () => {
    expect(mediaStrings({ a: [{ url: 'story_content/a.png?v=2' }, 'https://cdn.example/x.jpg'], b: { c: 'audio/n.mp3', d: 'notes.txt' } }))
      .toEqual(['story_content/a.png', 'audio/n.mp3']);
  });

  it('resolves against the bases, then by a unique file name', async () => {
    const files = await filesOf({ 'imsmanifest.xml': '<manifest/>', 'story_content/a.png': 'x', 'res/b.mp3': 'y', 'one/c.png': 'z', 'two/c.png': 'z' });
    expect(resolveMedia(files, 'a.png', ['story_content'])).toBe('story_content/a.png');
    expect(resolveMedia(files, 'media/b.mp3', [''])).toBe('res/b.mp3');
    expect(resolveMedia(files, 'c.png', [''])).toBeNull(); // two files share the name: no guess
    expect(unitMedia(files, ['a.png', 'b.mp3', 'a.png'], ['story_content'])).toEqual({ images: ['story_content/a.png'], audio: ['res/b.mp3'] });
  });
});

describe('SCORM pictures and narration (fake reader)', () => {
  it('Storyline: the picture-only slide is read from its picture, its narration is transcribed; text slides are not sent', async () => {
    const fx = storylineFixture();
    const { reader, pictures, sounds } = fakeReader();
    const x = await extractScorm(memorySource({ ...fx.files, 'story_content/team.jpg': pngHeader(1280, 720) }), INFO, undefined, { reader, limits: LIMITS });
    expect(pictures.map((p) => p.id)).toEqual(['story_content/team.jpg']);
    expect(sounds.map((s) => s.name)).toEqual(['story_content/narration.mp3']);
    const slide3 = x.blocks.filter((b) => citationLabel('scorm', b.locator) === 'Slide 3: Our team at work').map((b) => b.text).join('\n');
    expect(slide3).toContain('[Slide picture · photo — text]\nTeam board: 3 open cases');
    expect(slide3).toContain('Narration: Here the team reviews open cases each morning.');
    expect(x.blocks.find((b) => b.text.startsWith('Narration'))?.locator).toEqual(expect.objectContaining({ package_id: 41, unit_kind: 'slide', unit_index: 3, tool: 'storyline' }));
    expect(x.partialReasons).toEqual([]);
    expect(x.notes).toEqual(['1 slide was read from its pictures by the AI picture reader.', 'Narration was transcribed for 1 slide.']);
    expect(x.facts).toEqual(expect.objectContaining({ vision: 1, speech: 1, unread: 0, retry: null }));
    for (const s of fx.forbidden) expect(x.blocks.map((b) => b.text).join('\n')).not.toContain(s);
  });

  it('small pictures (icons) are never sent; a quiz-screen picture is left out and counted', async () => {
    const fx = storylineFixture();
    const icon = fakeReader();
    const y = await extractScorm(memorySource({ ...fx.files, 'story_content/team.jpg': pngHeader(64, 64) }), INFO, undefined, { reader: icon.reader, limits: LIMITS });
    expect(icon.pictures).toEqual([]);
    expect(y.facts?.unreadWhy).toBe('format');

    const quiz = fakeReader({ picture: () => ({ ok: true, note: { kind: 'slide', text: 'Question 2 of 5\nWho approves refunds?', visual: '' } }) });
    const before = await extractScorm(memorySource(fx.files), INFO);
    const x = await extractScorm(memorySource({ ...fx.files, 'story_content/team.jpg': pngHeader(1280, 720) }), INFO, undefined, { reader: quiz.reader, limits: LIMITS });
    expect(x.blocks.map((b) => b.text).join('\n')).not.toContain('Who approves refunds');
    expect(x.quarantinedBlocks).toBe(before.quarantinedBlocks + 1);
  });

  it('switched off: nothing is sent and the reason says so; the budget makes the read partial and retried', async () => {
    const fx = storylineFixture();
    const off = fakeReader({ on: false });
    const x = await extractScorm(memorySource(fx.files), INFO, undefined, { reader: off.reader, limits: LIMITS });
    expect(off.pictures).toEqual([]);
    expect(off.sounds).toEqual([]);
    expect(x.partialReasons.join(' ')).toMatch(/1 slide has no text the tutor can read \(pictures, video or narration only\); its pictures and 1 narration file weren't read: reading pictures and narration is switched off/);
    expect(x.facts).toEqual(expect.objectContaining({ unreadWhy: 'off', retry: 'off' }));

    const poor = fakeReader({ picture: () => ({ ok: false, why: 'budget' }), narration: () => ({ ok: false, why: 'budget' }) });
    const y = await extractScorm(memorySource({ ...fx.files, 'story_content/team.jpg': pngHeader(1280, 720) }), INFO, undefined, { reader: poor.reader, limits: LIMITS });
    expect(y.partialReasons.some((r) => r.includes("its pictures and 1 narration file weren't read: "))).toBe(true);
    expect(y.facts).toEqual(expect.objectContaining({ vision: 0, speech: 0, unread: 2, unreadWhy: 'budget', retry: 'budget' }));
  });

  it('HTML pages: a page of only a picture is read from it; its <audio> is transcribed', async () => {
    const fx = handBuiltFixture();
    const files: Record<string, string | Buffer> = { ...fx.files };
    const pages = Object.keys(files).filter((f) => f.endsWith('.html'));
    files[pages[0]] = '<html><head><title>Chart page</title></head><body><img src="img/chart.png" alt=""><audio src="snd/intro.mp3"></audio></body></html>';
    const { reader, pictures, sounds } = fakeReader({ picture: () => ({ ok: true, note: { kind: 'chart', text: 'Complaints by month', visual: 'A line chart that rises in March.' } }) });
    const x = await extractScorm(memorySource({ ...files, [`${pages[0].replace(/[^/]*$/, '')}img/chart.png`]: pngHeader(800, 600), [`${pages[0].replace(/[^/]*$/, '')}snd/intro.mp3`]: 'MP3' }), INFO, undefined, { reader, limits: LIMITS });
    expect(pictures).toHaveLength(1);
    expect(sounds).toHaveLength(1);
    const text = x.blocks.map((b) => b.text).join('\n');
    expect(text).toContain('[Picture · chart — text]\nComplaints by month');
    expect(text).toContain('Narration: ');
  });
});

describe('Captivate reader', () => {
  const cpm = [
    "cp.model = { data: { project_main: { slides:'Slide10,Slide20,Slide30,Slide40' } },",
    "Slide10:{ lb:'Welcome', accstr:'', from:1, img:{ ip:'dr/Slide10_bg.png' } },",
    "Slide20:{ lb:'Safety rules', accstr:'Wear gloves in the lab.', ip:'dr/20_img.png' },",
    "Slide30:{ lb:'Question 1', qtp:'MCQ', accstr:'Which glove?' },",
    "Slide40:{ lb:'Summary', accstr:'' }",
    '};',
  ].join('\n');
  const files = {
    'imsmanifest.xml': '<manifest/>',
    'index_scorm.html': '<html><body></body></html>',
    'assets/js/CPM.js': cpm,
    'dr/Slide10_bg.png': pngHeader(1024, 768),
    'dr/20_img.png': pngHeader(1024, 768, 1),
    'ar/10.mp3': 'MP3',
    'ar/40.mp3': 'MP3',
  };

  it('slides in the player order, titles from lb, text from accstr, media by reference or slide number; quiz slides dropped', async () => {
    expect(captivateDataPath(Object.keys(files))).toBe('assets/js/CPM.js');
    const tally = { questions: 0, parts: 0, get total() { return this.questions + this.parts; } };
    const out = await readCaptivate({ files: await filesOf(files), sco: { scoId: 'sco1', title: 'Lab safety', launch: 'index_scorm.html' }, tally } as never);
    expect(out.found).toBe(true);
    expect(out.units.map((u) => [u.index, u.title, u.blocks.map((b) => b.text), u.media])).toEqual([
      [1, 'Welcome', [], { images: ['dr/Slide10_bg.png'], audio: ['ar/10.mp3'] }],
      [2, 'Safety rules', ['Wear gloves in the lab.'], { images: ['dr/20_img.png'], audio: [] }],
      [4, 'Summary', [], { images: [], audio: ['ar/40.mp3'] }],
    ]);
    expect(tally.questions).toBe(1);
  });

  it('no slide list: not found (the generic reader runs)', async () => {
    const tally = { questions: 0, parts: 0, total: 0 };
    const out = await readCaptivate({ files: await filesOf({ ...files, 'assets/js/CPM.js': 'cp.model = {}' }), sco: { scoId: 's', title: 't', launch: 'index_scorm.html' }, tally } as never);
    expect(out.found).toBe(false);
  });
});
