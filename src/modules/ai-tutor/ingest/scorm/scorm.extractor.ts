/**
 * SCORM / xAPI / cmi5 packages → tutor blocks (v2 docs/ai-tutor/08, steps 1–5
 * and 8). Pure apart from the `PackageSource` (R2 in the worker, a Map in
 * tests); no package code ever runs.
 *
 *  1. read the manifest (imsmanifest.xml, else cmi5.xml, else tincan.xml);
 *  2. leave out SCOs/AUs on other sites (never fetched), SCOs titled like a
 *     quiz, and — in a package of several — SCOs with a mastery score;
 *  3. detect the authoring tool from file names and data markers;
 *  4. run its reader (Storyline, Rise, H5P, iSpring, Captivate), else the
 *     generic HTML reader (which also reads Lectora's text boxes);
 *     every reader drops quiz data from the structured data BEFORE flattening;
 *  4a. videos the pages show (`<video>`, player configs; a "video package"'s
 *     own video files) are read from a sidecar caption file in the package
 *     when there is one, else through the video pipeline (speech and screen,
 *     `PackageVideoReader`); their windows keep the unit's locator plus
 *     `media_start_seconds` / `media_end_seconds` (unit-video.ts);
 *  4b. with a media reader (TUTOR_VISION_ENABLED): the pictures of units with
 *     no text and every unit's narration are read by the vision / speech
 *     models (unit-media.ts) and added to their unit;
 *  5. one unit (slide / page / lesson) = one citation locator
 *     `{ package_id, sco_id, sco_title, unit_kind, unit_index, unit_title,
 *        tool, tool_ref }`;
 *  6. an honest summary: "Read 24 of 31 slides (Storyline). 6 slides have no
 *     text the tutor can read … Left out 10 quiz questions."
 *
 * Single-SCO packages keep their one SCO even when it has a mastery score:
 * Storyline and Rise set one on the whole course whenever a quiz is tracked,
 * and their readers already drop the questions one by one. (Doc 02 §9 lists
 * mastery-score items; applying it to the only SCO would hide every graded
 * course from the tutor.)
 */
import { createHash } from 'node:crypto';

import type { ScormLocator, ScormUnitKind } from '@/common/tutor-content';
import { toWebVtt } from '@/modules/media/captions.util';

import { extractCaptions } from '../extractors/captions.extractor';
import type { Block, Extraction } from '../ingest.types';
import { VIDEO_REASONS } from '../video/video-chunks';
import { detectTool } from './detect';
import { parseCmi5, parseImsManifest, parseTincan, type ManifestSco, type PackageManifest } from './manifest';
import { normalisePath, PackageFiles, PACKAGE_LIMITS, type PackageLimits, type PackageSource } from './package-files';
import { factsOf, UNREAD_WORDS, type MediaReader, type ReadFacts, type UnreadWhy } from '../vision/vision.types';
import { readCaptivate } from './readers/captivate.reader';
import { readH5p } from './readers/h5p.reader';
import { readHtml } from './readers/html.reader';
import { readIspring } from './readers/ispring.reader';
import { readRise } from './readers/rise.reader';
import { readScriptData, type ScriptDataOutput } from './readers/script-data.reader';
import { readStoryline } from './readers/storyline.reader';
import { isQuizTitle, QuizTally } from './scorm-quarantine';
import type { ReaderOutput, ScormTool, ScormUnit } from './scorm.types';
import { readUnitMedia, type MediaLimits } from './unit-media';
import { MAX_PACKAGE_VIDEOS, packageVideos, type UnitVideo } from './unit-video';

export { SCORM_READER_VERSION } from './scorm.types';

export interface ScormPackageInfo {
  packageId: number;
  title: string;
  /** The launch file the package row recorded at upload (fallback when the manifest names none). */
  entryPoint: string | null;
}

export interface ScormExtraction extends Extraction {
  tool: ScormTool | null;
  /** sha256 over every file read (path + bytes), in read order. */
  contentHash: string;
  /** Units with text / all content units (quiz units excluded). */
  unitsRead: number;
  unitsTotal: number;
  facts?: ReadFacts;
  /**
   * A video is still being read by the video jobs: nothing else is returned;
   * the source waits ('running', `reason`) under the video's content hash and
   * is read again when the video's read is finished.
   */
  videoPending?: { contentHash: string; reason: string };
  /** Videos left unread for a reason that passes (switched off, allowance, a failed read): the read is not cached. */
  videosToRetry?: number;
}

/**
 * What reading one video file of a package gave (the worker: the video
 * pipeline, cached by the file's ETag and size, charged to the owner org).
 * `extraction` blocks carry `{ start_seconds, end_seconds }` locators.
 */
export type PackageVideoOutcome =
  | { ok: true; extraction: Extraction }
  | { ok: 'pending'; contentHash: string; reason: string }
  | { ok: false; why: UnreadWhy };

export interface PackageVideoReader {
  /** Read one video file (a package path); never throws for the file itself. */
  read(path: string): Promise<PackageVideoOutcome>;
}

/** The vision / speech / video steps for a package (absent in tests of the text readers). */
export interface ScormMediaOptions {
  reader?: MediaReader;
  limits?: MediaLimits;
  /** Caption-free videos; without it they are not read ("switched off"). Sidecar captions are read either way. */
  videos?: PackageVideoReader;
}

const TOOL_LABEL: Record<ScormTool, string> = {
  storyline: 'Storyline', rise: 'Rise', h5p: 'H5P', captivate: 'Captivate', ispring: 'iSpring',
  lectora: 'Lectora', video: 'video package', hosted: 'hosted course', html: 'HTML pages', 'script-data': 'course data',
};
/** Tools detected but without a reader yet: page text only, always partial. */
const NO_READER: ScormTool[] = [];

const UNIT_WORDS: Record<ScormUnitKind, [string, string]> = {
  slide: ['slide', 'slides'], page: ['page', 'pages'], lesson: ['lesson', 'lessons'],
  block: ['block', 'blocks'], au: ['part', 'parts'], module: ['module', 'modules'], screen: ['screen', 'screens'],
  video: ['video', 'videos'], guide: ['guide', 'guides'],
};

export const SCORM_REASONS = {
  remote: "This package's content is on another website, so there is nothing inside it for the tutor to read. The tutor only reads what is inside the package.",
  hosted: 'This package only opens a course hosted on its authoring tool\'s website (for example Elucidat), so there is nothing inside it for the tutor to read.',
  noLaunch: "The tutor couldn't find the package's course pages.",
  allQuiz: 'Everything the tutor found in this package is quiz questions, so it was left out.',
  noText: "The tutor found no text it can read in this package. It may be pictures, video or narration only.",
  video: 'This package is a video with no speech or on-screen text the tutor can read.',
  limit: 'The package is larger than the tutor reads (2,000 files or 200 MB), so only part of it was read.',
  loader: "The package's page only shows a loading message, and the tutor found no course text in its scripts. Its course may be drawn from data the tutor can't read yet.",
} as const;

const toolNoReader = (tool: ScormTool) =>
  `There is no ${TOOL_LABEL[tool]} reader yet, so only the text on the package's web pages was read.`;
const noTextFor = (tool: ScormTool) =>
  tool === 'video' ? SCORM_REASONS.video
    : NO_READER.includes(tool) ? `This looks like a ${TOOL_LABEL[tool]} package. The tutor can't read ${TOOL_LABEL[tool]} slides yet.`
      : SCORM_REASONS.noText;

const plural = (n: number, [one, many]: [string, string]) => `${n} ${n === 1 ? one : many}`;

/** Why a video inside a package was not read, in plain words ("The package's video wasn't read: …"). */
export const PACKAGE_VIDEO_WORDS: Partial<Record<UnreadWhy, string>> = {
  video_off: 'reading videos is switched off on this server',
  budget: "your organization's monthly allowance for reading videos is used up; it is read next month",
  missing: "its file is missing from the package's storage",
  not_set_up: "video reading isn't set up on this server yet",
  format: "the tutor couldn't open the video file",
  failed: "the video reader couldn't read it this time; it is tried again tonight",
  limit: `the tutor reads at most ${MAX_PACKAGE_VIDEOS} videos per package`,
};
const videoWords = (why: UnreadWhy) => PACKAGE_VIDEO_WORDS[why] ?? UNREAD_WORDS[why];

/** A video's windows → blocks at the unit's locator plus the time window inside the video. */
function videoBlocks(x: Extraction, locator: ScormLocator, heading: string | null): Block[] {
  return x.blocks.map((b) => ({
    text: b.text,
    kind: b.kind,
    heading,
    locator: {
      ...locator,
      media_start_seconds: Math.floor(Number(b.locator.start_seconds ?? 0)),
      media_end_seconds: Math.ceil(Number(b.locator.end_seconds ?? b.locator.start_seconds ?? 0)),
    },
  }));
}

/** A sidecar caption file → caption windows, or null when it holds no cues. */
async function readCaptionFile(files: PackageFiles, path: string): Promise<Extraction | null> {
  const text = await files.text(path);
  if (!text) return null;
  try {
    const x = extractCaptions(toWebVtt(text));
    return x.blocks.length ? x : null;
  } catch {
    return null;
  }
}

async function readManifest(files: PackageFiles): Promise<PackageManifest | null> {
  const ims = files.resolve('imsmanifest.xml');
  if (ims) return parseImsManifest((await files.text(ims, 'data')) ?? '');
  const cmi5 = files.resolve('cmi5.xml');
  if (cmi5) return parseCmi5((await files.text(cmi5, 'data')) ?? '');
  const tincan = files.resolve('tincan.xml');
  if (tincan) return parseTincan((await files.text(tincan, 'data')) ?? '');
  return null;
}

function locatorOf(info: ScormPackageInfo, tool: ScormTool, u: ScormUnit): ScormLocator {
  return {
    package_id: info.packageId,
    sco_id: u.scoId,
    sco_title: u.scoTitle,
    unit_kind: u.kind,
    unit_index: u.index,
    unit_title: u.title,
    tool,
    tool_ref: u.toolRef ?? null,
  };
}

export async function extractScorm(
  source: PackageSource,
  info: ScormPackageInfo,
  limits: PackageLimits = PACKAGE_LIMITS,
  media?: ScormMediaOptions,
): Promise<ScormExtraction> {
  const files = await PackageFiles.open(source, limits);
  const tally = new QuizTally();
  const hash = () => {
    const h = createHash('sha256');
    for (const part of files.digestParts) h.update(part);
    return h.digest('hex');
  };
  const done = (over: Partial<ScormExtraction>): ScormExtraction => ({
    blocks: [], quarantinedBlocks: tally.total, partialReasons: [], tool: null, contentHash: hash(),
    unitsRead: 0, unitsTotal: 0, leftOutReason: tally.reason(), ...over,
  });

  const manifest = await readManifest(files);
  let scos: ManifestSco[] = manifest?.scos ?? [];
  if (!scos.length && info.entryPoint) {
    const href = info.entryPoint.trim();
    const remote = /^[a-z][a-z0-9+.-]*:|^\/\//i.test(href);
    scos = [{ scoId: 'package', title: manifest?.title ?? info.title, href: remote ? href : normalisePath(href), remote, files: [], masteryScore: null }];
  }

  // SCO-level quarantine and remote content, before anything is read.
  const remote = scos.filter((s) => s.remote);
  const local = scos.filter((s) => !s.remote && s.href);
  const seenHref = new Set<string>();
  const content = local.filter((s) => {
    const quiz = isQuizTitle(s.title) || (local.length > 1 && s.masteryScore !== null);
    if (quiz) tally.parts++;
    return !quiz;
  }).filter((s) => {
    // AUs that launch one file with different query strings and list no
    // files of their own (ADL's cmi5 examples: index.html?pages=3) are one set
    // of pages: read once. SCOs with their own file lists (the golf examples'
    // shared launch page) are kept.
    const key = `${s.href}\n${s.files.join('\n')}`;
    if (seenHref.has(key)) return false;
    seenHref.add(key);
    return true;
  });
  if (!content.length) {
    if (tally.total > 0) return done({ emptyReason: SCORM_REASONS.allQuiz });
    return done({ unsupportedReason: remote.length ? SCORM_REASONS.remote : SCORM_REASONS.noLaunch });
  }

  let tool = await detectTool(files, content);
  if (tool === 'hosted') return done({ tool, unsupportedReason: SCORM_REASONS.hosted });

  const partialReasons: string[] = [];
  const units: ScormUnit[] = [];
  const reader = tool === 'storyline' ? readStoryline
    : tool === 'rise' ? readRise
      : tool === 'h5p' ? readH5p
        : tool === 'ispring' ? readIspring
          : tool === 'captivate' ? readCaptivate
            : null;
  let rest = content;
  let readerFailed = false;
  if (reader) {
    const out: ReaderOutput = await reader({ files, sco: content[0], tally });
    if (out.found) {
      units.push(...out.units);
      partialReasons.push(...out.partialReasons);
      rest = content.slice(1);
    } else {
      readerFailed = true;
      partialReasons.push(`The ${TOOL_LABEL[tool]} course data couldn't be read, so only the text on the package's web pages was read.`);
    }
  } else if (NO_READER.includes(tool)) {
    partialReasons.push(toolNoReader(tool));
  }
  for (const sco of rest) {
    const out = await readHtml({ files, sco, tally, siblingPages: content.length === 1 });
    units.push(...out.units);
    partialReasons.push(...out.partialReasons);
  }

  // Script-data courses: the pages' own scripts hold the course as data (reader s5).
  let script: ScriptDataOutput | null = null;
  if (!reader && (tool === 'html' || tool === 'video')) {
    const pages = units.filter((u) => u.source).map((u) => ({ path: u.source!, sco: content.find((s) => s.scoId === u.scoId) ?? content[0] }));
    const seenPage = new Set<string>();
    script = await readScriptData(files, pages.filter((p) => !seenPage.has(p.path) && seenPage.add(p.path)), tally);
    if (script.found) {
      const placed = new Set<string>();
      for (const u of units) {
        const extra = u.source && !placed.has(u.source) ? script.pageBlocks.get(u.source) : undefined;
        if (!extra) continue;
        placed.add(u.source!);
        u.blocks = [...(u.loader === 'placeholder' ? [] : u.blocks), ...extra];
        u.loader = null;
      }
      units.push(...script.units);
      partialReasons.push(...script.partialReasons);
      tool = 'script-data';
    } else script = null;
  }
  // Loader pages (reader s5): a placeholder's text is never read; a page of a few words that its
  // scripts fill is dropped beside course data, and never makes a package readable on its own.
  for (const u of units) if (u.loader === 'placeholder') u.blocks = [];
  const hasText = (u: ScormUnit) => u.blocks.some((b) => b.text.trim());
  const onlyLoaders = units.some((u) => u.loader) && !units.some((u) => !u.loader && (hasText(u) || u.videos?.length));
  for (let i = units.length - 1; i >= 0; i--) {
    const u = units[i];
    if (u.loader && !u.videos?.length && (script || onlyLoaders || u.loader === 'placeholder')) units.splice(i, 1);
  }
  if (onlyLoaders && !units.length) return done({ tool, unsupportedReason: SCORM_REASONS.loader, unitsTotal: 0 });

  if (remote.length) {
    partialReasons.push(`${plural(remote.length, ['part', 'parts'])} of this package ${remote.length === 1 ? 'is' : 'are'} on another website and ${remote.length === 1 ? 'was' : 'were'} not read.`);
  }
  if (files.skippedCount('limit')) partialReasons.push(SCORM_REASONS.limit);
  const tooLarge = files.skippedCount('too_large');
  if (tooLarge) partialReasons.push(`${plural(tooLarge, ['file was', 'files were'])} too large to read.`);

  // Videos: a "video package" whose pages name none gives its own video files to its first page.
  if (tool === 'video' && !units.some((u) => u.videos?.length)) {
    const all = packageVideos(files);
    if (all.length) {
      if (!units.length) {
        const sco = content[0];
        units.push({ scoId: sco.scoId, scoTitle: sco.title, kind: 'page', index: 1, title: sco.title ?? info.title, blocks: [] });
      }
      units[0].videos = all;
    }
  }
  const notes: string[] = [];
  const video = await readVideos(units, files, media?.videos, (u) => locatorOf(info, tool, u), tool === 'video');
  if (video.pending) return done({ tool, videoPending: video.pending });
  partialReasons.push(...video.partialReasons);
  notes.push(...video.notes);
  const videosToRetry = video.unread.filter((w) => w === 'video_off' || w === 'budget' || w === 'failed' || w === 'not_set_up').length;

  // Pictures of picture-only units, and narration (vision / speech).
  let facts: ReadFacts | undefined;
  let unreadPictureWhy: { also: string; why: string } | null = null;
  if (media?.reader && media.limits) {
    const m = await readUnitMedia(units, files, media.reader, tally, media.limits);
    for (let i = units.length - 1; i >= 0; i--) if (units[i].quiz) units.splice(i, 1);
    facts = factsOf(m.picturesRead, m.narrationRead, [...m.unreadPictures, ...m.unreadNarration, ...video.unread]);
    const kindsNow = [...new Set(units.map((u) => u.kind))];
    const w: [string, string] = kindsNow.length === 1 ? UNIT_WORDS[kindsNow[0]] : ['part', 'parts'];
    if (m.picturesRead) notes.push(`${plural(m.picturesRead, w)} ${m.picturesRead === 1 ? 'was' : 'were'} read from ${m.picturesRead === 1 ? 'its pictures' : 'their pictures'} by the AI picture reader.`);
    if (m.narrationRead) notes.push(`Narration was transcribed for ${plural(m.narrationRead, w)}.`);
    const pictureWhy = m.unreadPictures.length ? factsOf(0, 0, m.unreadPictures).unreadWhy! : null;
    const narrationWhy = m.unreadNarration.length ? factsOf(0, 0, m.unreadNarration).unreadWhy! : null;
    const soundFiles = plural(m.unreadNarration.length, ['narration file', 'narration files']);
    if (pictureWhy) {
      // Same reason for both: one sentence ("its pictures and 1 narration file weren't read: …").
      const also = narrationWhy === pictureWhy ? ` and ${soundFiles}` : '';
      unreadPictureWhy = { also, why: UNREAD_WORDS[pictureWhy] };
    }
    if (narrationWhy && narrationWhy !== pictureWhy) {
      const sentence = `${soundFiles} ${m.unreadNarration.length === 1 ? "wasn't" : "weren't"} transcribed: ${UNREAD_WORDS[narrationWhy]}.`;
      if (narrationWhy === 'limit' || narrationWhy === 'failed' || narrationWhy === 'budget') partialReasons.push(sentence);
      else notes.push(sentence);
    }
  } else if (video.unread.length || video.read) {
    facts = factsOf(0, 0, video.unread);
  }
  if (facts && video.read) facts.videos = video.read;

  const withText = units.filter((u) => u.blocks.some((b) => b.text.trim()) || video.blocks.get(u)?.length
    || u.parts?.some((p) => p.blocks.some((b) => b.text.trim())));
  const kinds = [...new Set(units.map((u) => u.kind))];
  const words: [string, string] = kinds.length === 1 ? UNIT_WORDS[kinds[0]] : ['part', 'parts'];
  const empty = units.length - withText.length;
  if (empty && withText.length) {
    const why = unreadPictureWhy ? `; ${empty === 1 ? 'its' : 'their'} pictures${unreadPictureWhy.also} weren't read: ${unreadPictureWhy.why}` : '';
    partialReasons.push(`${plural(empty, words)} ${empty === 1 ? 'has' : 'have'} no text the tutor can read (pictures, video or narration only)${why}.`);
  }

  if (!withText.length) {
    // Say why, when files were skipped for size or the package limit.
    const limits = partialReasons.filter((r) => r === SCORM_REASONS.limit || /too large to read/.test(r));
    if (!units.length && tally.total > 0 && !limits.length) return done({ tool, emptyReason: SCORM_REASONS.allQuiz, facts });
    const why = readerFailed
      ? `This looks like a ${TOOL_LABEL[tool]} package, but the tutor couldn't read its course data.`
      : video.unreadWhy
        ? `${tool === 'video' ? 'This package is a video' : 'This package shows video'}, and the tutor didn't read it: ${videoWords(video.unreadWhy)}.`
      : unreadPictureWhy
        ? `This looks like a ${TOOL_LABEL[tool]} package whose ${words[1]} are pictures and narration, and the tutor didn't read them: ${unreadPictureWhy.why}.`
        : noTextFor(tool);
    return done({ tool, unsupportedReason: [why, ...limits].join(' '), unitsTotal: units.length, facts, videosToRetry });
  }

  const blocks: Block[] = [];
  for (const u of withText) {
    const locator = locatorOf(info, tool, u) as unknown as Record<string, unknown>;
    for (const b of u.blocks) {
      if (!b.text.trim()) continue;
      blocks.push({ text: b.text, kind: b.kind, heading: u.title, locator });
    }
    for (const part of u.parts ?? []) {
      for (const b of part.blocks) {
        if (!b.text.trim()) continue;
        blocks.push({ text: b.text, kind: b.kind, heading: u.title, locator: { ...locator, ...part.at } });
      }
    }
    blocks.push(...(video.blocks.get(u) ?? []));
  }
  return done({
    tool,
    videosToRetry,
    quarantinedBlocks: tally.total + video.leftOut,
    leftOutReason: leftOutWith(tally, video.leftOut),
    blocks,
    partialReasons,
    summary: script ? scriptSummary(withText, script) : `Read ${withText.length} of ${plural(units.length, words)} (${TOOL_LABEL[tool]}).`,
    notes,
    unitsRead: withText.length,
    unitsTotal: units.length,
    facts,
  });
}

/** "Read 6 modules, 41 screens and 8 video scripts (course data)." */
function scriptSummary(read: ScormUnit[], script: ScriptDataOutput): string {
  const n = (k: ScormUnit['kind']) => read.filter((u) => u.kind === k).length;
  const items = [
    [n('page'), ['page', 'pages']], [n('module'), ['module', 'modules']], [n('screen'), ['screen', 'screens']],
    [script.counts.videoScripts, ['video script', 'video scripts']], [script.counts.captionFiles, ['caption file', 'caption files']],
    [n('guide'), ['guide (PDF)', 'guides (PDF)']],
  ] as Array<[number, [string, string]]>;
  const parts = items.filter(([c]) => c > 0).map(([c, w]) => plural(c, w));
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? 'the course data';
  return `Read ${list} (course data).`;
}

/** The quiz sentence plus the video's answer-key screens, when any. */
function leftOutWith(tally: QuizTally, videoLeftOut: number): string | null {
  return [tally.reason(), videoLeftOut ? VIDEO_REASONS.leftOut(videoLeftOut) : null].filter(Boolean).join(' ') || null;
}

interface VideoStep {
  /** Video windows per unit, at the unit's locator + time. */
  blocks: Map<ScormUnit, Block[]>;
  /** Videos read (captions or speech and screen). */
  read: number;
  /** One entry per video not read. */
  unread: UnreadWhy[];
  /** The most actionable reason, for a package with no other text. */
  unreadWhy: UnreadWhy | null;
  partialReasons: string[];
  notes: string[];
  /** Screens left out of the videos (answer key …). */
  leftOut: number;
  pending: { contentHash: string; reason: string } | null;
}

const VIDEO_WHY_ORDER: UnreadWhy[] = ['video_off', 'not_set_up', 'budget', 'failed', 'missing', 'format', 'limit'];

/**
 * Read every unit's videos: a sidecar caption file when there is one (no
 * model call), else the video reader. Each file is read once (the first unit
 * that shows it gets its windows). Every caption-free video is started
 * before waiting on any, so a package's videos are read side by side.
 */
async function readVideos(
  units: ScormUnit[],
  files: PackageFiles,
  reader: PackageVideoReader | undefined,
  locatorFor: (u: ScormUnit) => ScormLocator,
  videoPackage: boolean,
): Promise<VideoStep> {
  const step: VideoStep = { blocks: new Map(), read: 0, unread: [], unreadWhy: null, partialReasons: [], notes: [], leftOut: 0, pending: null };
  const items: Array<{ unit: ScormUnit; video: UnitVideo }> = [];
  const seen = new Set<string>();
  for (const unit of units) {
    for (const video of unit.videos ?? []) {
      if (seen.has(video.path)) continue;
      seen.add(video.path);
      items.push({ unit, video });
    }
  }
  if (!items.length) return step;
  const over = items.splice(MAX_PACKAGE_VIDEOS);
  const lone = items.length === 1 && !over.length;
  const subject = (u: ScormUnit) => (lone && videoPackage ? "The package's video"
    : `The video on ${UNIT_WORDS[u.kind][0]} ${u.index}`);

  let fromCaptions = 0;
  let fromSpeech = 0;
  const unreadBy = new Map<UnreadWhy, ScormUnit[]>();
  for (const { unit, video } of items) {
    let outcome: PackageVideoOutcome | null = null;
    let byCaptions = false;
    if (video.captions) {
      const x = await readCaptionFile(files, video.captions);
      if (x) {
        outcome = { ok: true, extraction: x };
        byCaptions = true;
      }
    }
    outcome ??= reader ? await reader.read(video.path) : { ok: false, why: 'video_off' };
    if (outcome.ok === 'pending') {
      step.pending ??= { contentHash: outcome.contentHash, reason: outcome.reason };
      continue;
    }
    if (!outcome.ok) {
      unreadBy.set(outcome.why, [...(unreadBy.get(outcome.why) ?? []), unit]);
      step.unread.push(outcome.why);
      continue;
    }
    const x = outcome.extraction;
    step.leftOut += x.quarantinedBlocks;
    for (const r of x.partialReasons) step.partialReasons.push(`${subject(unit)}: ${r}`);
    if (!x.blocks.length) {
      if (!x.quarantinedBlocks) step.notes.push(`${subject(unit)} has no speech or on-screen text for the tutor to read.`);
      continue;
    }
    step.blocks.set(unit, [...(step.blocks.get(unit) ?? []), ...videoBlocks(x, locatorFor(unit), unit.title)]);
    unit.videoRead = true;
    step.read++;
    if (byCaptions) fromCaptions++;
    else fromSpeech++;
  }
  if (step.pending) return step;
  if (over.length) {
    unreadBy.set('limit', over.map((o) => o.unit));
    step.unread.push(...over.map((): UnreadWhy => 'limit'));
  }

  const them = (n: number, one: string, many: string) => (n === 1 ? one : many);
  const name = (n: number) => (lone && videoPackage ? "the package's video" : `${n} ${them(n, 'video', 'videos')}`);
  if (fromSpeech) step.notes.push(`Read ${name(fromSpeech)} from ${them(fromSpeech, 'its', 'their')} speech and screen (no captions needed).`);
  if (fromCaptions) step.notes.push(`Read ${name(fromCaptions)} from ${them(fromCaptions, 'its caption file', 'their caption files')} in the package.`);
  for (const [why, us] of unreadBy) {
    const who = us.length === 1 ? subject(us[0]) : `${us.length} videos`;
    step.partialReasons.push(`${who} ${us.length === 1 ? "wasn't" : "weren't"} read: ${videoWords(why)}.`);
  }
  step.unreadWhy = VIDEO_WHY_ORDER.find((w) => unreadBy.has(w)) ?? null;
  return step;
}
