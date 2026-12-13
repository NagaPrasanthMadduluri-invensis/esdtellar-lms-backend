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

import type { Block, Extraction } from '../ingest.types';
import { detectTool } from './detect';
import { parseCmi5, parseImsManifest, parseTincan, type ManifestSco, type PackageManifest } from './manifest';
import { normalisePath, PackageFiles, PACKAGE_LIMITS, type PackageLimits, type PackageSource } from './package-files';
import { factsOf, UNREAD_WORDS, type MediaReader, type ReadFacts } from '../vision/vision.types';
import { readCaptivate } from './readers/captivate.reader';
import { readH5p } from './readers/h5p.reader';
import { readHtml } from './readers/html.reader';
import { readIspring } from './readers/ispring.reader';
import { readRise } from './readers/rise.reader';
import { readStoryline } from './readers/storyline.reader';
import { isQuizTitle, QuizTally } from './scorm-quarantine';
import type { ReaderOutput, ScormTool, ScormUnit } from './scorm.types';
import { readUnitMedia, type MediaLimits } from './unit-media';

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
}

/** The vision / speech step for a package (absent in tests of the text readers). */
export interface ScormMediaOptions {
  reader: MediaReader;
  limits: MediaLimits;
}

const TOOL_LABEL: Record<ScormTool, string> = {
  storyline: 'Storyline', rise: 'Rise', h5p: 'H5P', captivate: 'Captivate', ispring: 'iSpring',
  lectora: 'Lectora', video: 'video package', hosted: 'hosted course', html: 'HTML pages',
};
/** Tools detected but without a reader yet: page text only, always partial. */
const NO_READER: ScormTool[] = ['video'];

const UNIT_WORDS: Record<ScormUnitKind, [string, string]> = {
  slide: ['slide', 'slides'], page: ['page', 'pages'], lesson: ['lesson', 'lessons'],
  block: ['block', 'blocks'], au: ['part', 'parts'],
};

export const SCORM_REASONS = {
  remote: "This package's content is on another website, so there is nothing inside it for the tutor to read. The tutor only reads what is inside the package.",
  hosted: 'This package only opens a course hosted on its authoring tool\'s website (for example Elucidat), so there is nothing inside it for the tutor to read.',
  noLaunch: "The tutor couldn't find the package's course pages.",
  allQuiz: 'Everything the tutor found in this package is quiz questions, so it was left out.',
  noText: "The tutor found no text it can read in this package. It may be pictures, video or narration only.",
  video: "This package is a video. The tutor can't read videos inside packages yet.",
  limit: 'The package is larger than the tutor reads (2,000 files or 200 MB), so only part of it was read.',
} as const;

const toolNoReader = (tool: ScormTool) =>
  `There is no ${TOOL_LABEL[tool]} reader yet, so only the text on the package's web pages was read.`;
const noTextFor = (tool: ScormTool) =>
  tool === 'video' ? SCORM_REASONS.video
    : NO_READER.includes(tool) ? `This looks like a ${TOOL_LABEL[tool]} package. The tutor can't read ${TOOL_LABEL[tool]} slides yet.`
      : SCORM_REASONS.noText;

const plural = (n: number, [one, many]: [string, string]) => `${n} ${n === 1 ? one : many}`;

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

  const tool = await detectTool(files, content);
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

  if (remote.length) {
    partialReasons.push(`${plural(remote.length, ['part', 'parts'])} of this package ${remote.length === 1 ? 'is' : 'are'} on another website and ${remote.length === 1 ? 'was' : 'were'} not read.`);
  }
  if (files.skippedCount('limit')) partialReasons.push(SCORM_REASONS.limit);
  const tooLarge = files.skippedCount('too_large');
  if (tooLarge) partialReasons.push(`${plural(tooLarge, ['file was', 'files were'])} too large to read.`);

  // Pictures of picture-only units, and narration (vision / speech).
  const notes: string[] = [];
  let facts: ReadFacts | undefined;
  let unreadPictureWhy: { also: string; why: string } | null = null;
  if (media) {
    const m = await readUnitMedia(units, files, media.reader, tally, media.limits);
    for (let i = units.length - 1; i >= 0; i--) if (units[i].quiz) units.splice(i, 1);
    facts = factsOf(m.picturesRead, m.narrationRead, [...m.unreadPictures, ...m.unreadNarration]);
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
  }

  const withText = units.filter((u) => u.blocks.some((b) => b.text.trim()));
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
      : unreadPictureWhy
        ? `This looks like a ${TOOL_LABEL[tool]} package whose ${words[1]} are pictures and narration, and the tutor didn't read them: ${unreadPictureWhy.why}.`
        : noTextFor(tool);
    return done({ tool, unsupportedReason: [why, ...limits].join(' '), unitsTotal: units.length, facts });
  }

  const blocks: Block[] = [];
  for (const u of withText) {
    const locator = locatorOf(info, tool, u) as unknown as Record<string, unknown>;
    for (const b of u.blocks) {
      if (!b.text.trim()) continue;
      blocks.push({ text: b.text, kind: b.kind, heading: u.title, locator });
    }
  }
  return done({
    tool,
    blocks,
    partialReasons,
    summary: `Read ${withText.length} of ${plural(units.length, words)} (${TOOL_LABEL[tool]}).`,
    notes,
    unitsRead: withText.length,
    unitsTotal: units.length,
    facts,
  });
}
