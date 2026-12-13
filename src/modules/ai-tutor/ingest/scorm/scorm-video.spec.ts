import { citationLabel } from '@/common/tutor-content';

import { playerConfigFixture, videoPackageFixture } from '../../../../../test/fixtures/scorm-packages';
import { chunkBlocks } from '../chunker';
import type { Extraction } from '../ingest.types';
import { detectTool } from './detect';
import { parseImsManifest } from './manifest';
import { memorySource, PackageFiles } from './package-files';
import { extractScorm, type PackageVideoOutcome, type PackageVideoReader } from './scorm.extractor';
import { packageVideos, pageVideos, quotedRefs, sidecarCaptions } from './unit-video';
import { visibleText } from './html-visible';

const INFO = { packageId: 77, title: 'Package', entryPoint: null };

/** What the video pipeline gives for a 40 s clip: two speech windows and a screen. */
const SPOKEN: Extraction = {
  blocks: [
    { text: 'A customer calls about a damaged delivery. Apologise first.', kind: 'cue', heading: null, locator: { start_seconds: 0, end_seconds: 21 } },
    { text: '[On screen at 00:24 · slide]\nOffer a replacement', kind: 'paragraph', heading: null, locator: { start_seconds: 21, end_seconds: 40 } },
  ],
  quarantinedBlocks: 0,
  partialReasons: [],
  summary: "Read from the video's speech and screen (no captions needed).",
  leftOutReason: null,
};

/** A fake video reader: records the paths asked for and answers from `answer`. */
function fakeReader(answer: (path: string) => PackageVideoOutcome): PackageVideoReader & { asked: string[] } {
  const asked: string[] = [];
  return { asked, read: async (path) => { asked.push(path); return answer(path); } };
}

const open = (files: Record<string, string | Buffer>) => PackageFiles.open(memorySource(files));

describe('videos inside SCORM packages', () => {
  describe('detection and locating the video', () => {
    it('a page that only plays a clip is a video package; a course with clips is not', async () => {
      const video = videoPackageFixture();
      const files = await open(video.files);
      const scos = parseImsManifest(video.files['imsmanifest.xml'] as string)!.scos;
      expect(await detectTool(files, scos)).toBe('video');

      const course = playerConfigFixture();
      const courseFiles = await open(course.files);
      expect(await detectTool(courseFiles, parseImsManifest(course.files['imsmanifest.xml'] as string)!.scos)).toBe('html');
    });

    it('quoted video and caption names in markup and scripts (JSON escapes and entities undone; URLs refused)', () => {
      expect(quotedRefs('<a href="clips/a.mp4">x</a> setup({"file":"..\\/m\\/b.M4V?v=2"}) data-setup="{&quot;src&quot;:&quot;c.webm&quot;}"', 'video'))
        .toEqual(['clips/a.mp4', '../m/b.M4V', 'c.webm']);
      expect(quotedRefs('src: "https://cdn.example/x.mp4", other: "//cdn/y.mov", z: `d.mov`', 'video')).toEqual(['d.mov']);
      expect(quotedRefs('tracks: [{ file: "subs/a_en.srt" }, { file: "b.vtt" }]', 'captions')).toEqual(['subs/a_en.srt', 'b.vtt']);
    });

    it('`<video>`/`<source>` and `<track>` from the parsed page; hidden players count, quiz containers do not', () => {
      const v = visibleText('<div hidden><video src="a.mp4"><track kind="captions" src="a.vtt"><track kind="chapters" src="ch.vtt"></video></div>'
        + '<form><video><source src="quiz.mp4"></video><input type="radio"></form>'
        + '<video><source src="https://cdn/x.mp4"><source src="b.webm"></video>');
      expect(v.videos).toEqual([{ sources: ['a.mp4'], tracks: ['a.vtt'] }, { sources: ['b.webm'], tracks: [] }]);
    });

    it('sidecar captions: a <track>, else a same-named .vtt/.srt beside the video (English and .vtt first), else the folder\'s only one', async () => {
      const files = await open({
        'm/clip.mp4': 'v', 'm/clip.fr.vtt': 'c', 'm/clip_en.srt': 'c', 'm/clip-en.vtt': 'c', 'm/other.vtt': 'c',
        'n/solo.mp4': 'v', 'n/subtitles.vtt': 'c',
        'o/a.mp4': 'v', 'o/b.mp4': 'v', 'o/subs.vtt': 'c',
        't/x.mp4': 'v', 't/track.vtt': 'c',
      });
      expect(sidecarCaptions(files, 'm/clip.mp4')).toBe('m/clip-en.vtt');
      expect(sidecarCaptions(files, 'n/solo.mp4')).toBe('n/subtitles.vtt');
      expect(sidecarCaptions(files, 'o/a.mp4')).toBeNull();
      expect(sidecarCaptions(files, 't/x.mp4', ['t/track.vtt'])).toBe('t/track.vtt');
      expect(sidecarCaptions(files, 't/x.mp4', ['t/missing.vtt'])).toBe('t/track.vtt'); // the folder's only one
    });

    it("a page's videos: <video> first, then player configs in the page, then in its local scripts; vendor scripts and stray files ignored", async () => {
      const fx = playerConfigFixture();
      const files = await open(fx.files);
      const page = async (p: string) => {
        const html = fx.files[p] as string;
        return pageVideos(files, p, html, visibleText(html).videos);
      };
      expect(await page('pages/intro.html')).toEqual({ videos: [], missing: 0 });
      expect(await page('pages/demo.html')).toEqual({ videos: [{ path: 'media/check.mp4', captions: 'media/check_en.srt' }], missing: 0 });
      expect(await page('pages/walkthrough.html')).toEqual({ videos: [{ path: 'media/bay.webm', captions: null }], missing: 0 });
      const missing = await pageVideos(files, 'x.html', '<video src="gone.mp4"></video>', visibleText('<video src="gone.mp4"></video>').videos);
      expect(missing).toEqual({ videos: [], missing: 1 });
      expect(packageVideos(files).map((v) => v.path)).toEqual(['media/bay.webm', 'media/check.mp4', 'media/decoy.mp4']);
    });
  });

  describe('reading them', () => {
    it('a video package whose video is read: ready, SCORM locator + time window, "Video at MM:SS in <unit>"', async () => {
      const reader = fakeReader(() => ({ ok: true, extraction: SPOKEN }));
      const x = await extractScorm(memorySource(videoPackageFixture().files), INFO, undefined, { videos: reader });
      expect(reader.asked).toEqual(['media/scenario.mp4']);
      expect(x.tool).toBe('video');
      expect(x.partialReasons).toEqual([]); // ready
      expect(x.summary).toBe('Read 1 of 1 page (video package).');
      expect(x.notes).toEqual(["Read the package's video from its speech and screen (no captions needed)."]);
      expect(x.facts).toEqual(expect.objectContaining({ videos: 1, unread: 0, retry: null }));
      expect(x.videosToRetry).toBe(0);
      const video = x.blocks.filter((b) => 'media_start_seconds' in b.locator);
      expect(video.map((b) => b.locator)).toEqual([0, 21].map((start, i) => ({
        package_id: 77, sco_id: 'ITEM-1', sco_title: 'Handling a complaint', unit_kind: 'page', unit_index: 1,
        unit_title: 'Handling a complaint', tool: 'video', tool_ref: null,
        media_start_seconds: start, media_end_seconds: [21, 40][i],
      })));
      const chunks = chunkBlocks(x.blocks);
      expect(chunks.map((c) => citationLabel('scorm', c.locator))).toEqual([
        'Page 1: Handling a complaint', 'Video at 00:00 in Handling a complaint', 'Video at 00:21 in Handling a complaint',
      ]);
      expect(chunks.map((c) => c.text).join('\n')).toContain('Apologise first.');
    });

    it('a sidecar .vtt beside the video wins: read as captions, no video read started', async () => {
      const reader = fakeReader(() => { throw new Error('must not be called'); });
      const x = await extractScorm(memorySource(videoPackageFixture({ sidecar: true }).files), INFO, undefined, { videos: reader });
      expect(reader.asked).toEqual([]);
      expect(x.partialReasons).toEqual([]);
      expect(x.notes).toEqual(["Read the package's video from its caption file in the package."]);
      const text = x.blocks.filter((b) => 'media_start_seconds' in b.locator).map((b) => b.text).join(' ');
      expect(text).toContain('First, apologise and log the complaint in the service desk.');
      expect(x.blocks.find((b) => 'media_start_seconds' in b.locator)!.locator).toEqual(expect.objectContaining({ media_start_seconds: 1, media_end_seconds: 19 }));
    });

    it('while the video is being read: pending under the video\'s hash, with the plain-video wording', async () => {
      const reading = "Reading the video's speech and screen (no captions needed). A long video takes a few minutes.";
      const reader = fakeReader(() => ({ ok: 'pending', contentHash: 'h1', reason: reading }));
      const x = await extractScorm(memorySource(videoPackageFixture().files), INFO, undefined, { videos: reader });
      expect(x.videoPending).toEqual({ contentHash: 'h1', reason: reading });
      expect(x.blocks).toEqual([]);
    });

    it('switched off / over the allowance / missing: partial when the page has text, with a plain reason; retried later', async () => {
      const off = await extractScorm(memorySource(videoPackageFixture().files), INFO, undefined, {});
      expect(off.partialReasons).toEqual(["The package's video wasn't read: reading videos is switched off on this server."]);
      expect(off.facts).toEqual(expect.objectContaining({ unread: 1, unreadWhy: 'video_off', retry: 'video_off' }));
      expect(off.videosToRetry).toBe(1);

      const budget = await extractScorm(memorySource(videoPackageFixture().files), INFO, undefined, { videos: fakeReader(() => ({ ok: false, why: 'budget' })) });
      expect(budget.partialReasons).toEqual(["The package's video wasn't read: your organization's monthly allowance for reading videos is used up; it is read next month."]);
      expect(budget.facts).toEqual(expect.objectContaining({ retry: 'budget' }));

      const missing = await extractScorm(memorySource(videoPackageFixture().files), INFO, undefined, { videos: fakeReader(() => ({ ok: false, why: 'missing' })) });
      expect(missing.partialReasons).toEqual(["The package's video wasn't read: its file is missing from the package's storage."]);
      expect(missing.videosToRetry).toBe(0);
    });

    it('a video package with no text of its own and an unread video is unsupported, saying why', async () => {
      const fx = videoPackageFixture();
      fx.files['index.html'] = '<html><body><video src="media/scenario.mp4"></video></body></html>';
      const x = await extractScorm(memorySource(fx.files), INFO, undefined, { videos: fakeReader(() => ({ ok: false, why: 'budget' })) });
      expect(x.unsupportedReason).toBe("This package is a video, and the tutor didn't read it: your organization's monthly allowance for reading videos is used up; it is read next month.");
      expect(x.blocks).toEqual([]);
    });

    it('a long video read in part keeps the reason; answer-key screens are counted', async () => {
      const read: Extraction = { ...SPOKEN, partialReasons: ['Read the first 3 hours.'], quarantinedBlocks: 1, leftOutReason: 'x' };
      const x = await extractScorm(memorySource(videoPackageFixture().files), INFO, undefined, { videos: fakeReader(() => ({ ok: true, extraction: read })) });
      expect(x.partialReasons).toEqual(["The package's video: Read the first 3 hours."]);
      expect(x.quarantinedBlocks).toBe(1);
      expect(x.leftOutReason).toBe('Left out 1 screen that looks like an answer key, solutions, rubric or instructor notes.');
    });

    it('a course with clips in player configs: captions from the config, the other clip read, each on its page', async () => {
      const reader = fakeReader(() => ({ ok: true, extraction: SPOKEN }));
      const x = await extractScorm(memorySource(playerConfigFixture().files), INFO, undefined, { videos: reader });
      expect(x.tool).toBe('html');
      expect(reader.asked).toEqual(['media/bay.webm']);
      expect(x.notes).toEqual(['Read 1 video from its speech and screen (no captions needed).', 'Read 1 video from its caption file in the package.']);
      const labels = [...new Set(chunkBlocks(x.blocks).map((c) => citationLabel('scorm', c.locator)))];
      expect(labels).toEqual([
        'Page 1: Forklift safety', 'Page 2: Pre-shift check', 'Video at 00:01 in Pre-shift check',
        'Page 3: Loading bay walkthrough', 'Video at 00:00 in Loading bay walkthrough', 'Video at 00:21 in Loading bay walkthrough',
      ]);
      expect(x.blocks.map((b) => b.text).join(' ')).toContain('Check the forks for cracks.');
    });

    it('a page that shows a video missing from the package says so', async () => {
      const fx = videoPackageFixture();
      delete fx.files['media/scenario.mp4'];
      const x = await extractScorm(memorySource(fx.files), INFO, undefined, { videos: fakeReader(() => ({ ok: true, extraction: SPOKEN })) });
      expect(x.partialReasons).toContain("1 video the package's pages show is missing from it.");
    });
  });
});
