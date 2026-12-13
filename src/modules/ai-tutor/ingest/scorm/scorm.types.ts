/** Shapes shared by the SCORM readers (v2 docs/ai-tutor/08). Pure data. */
import type { ScormUnitKind } from '@/common/tutor-content';

import type { VisibleBlock } from './html-visible';
import type { ManifestSco } from './manifest';
import type { PackageFiles } from './package-files';
import type { QuizTally } from './scorm-quarantine';
import type { UnitVideo } from './unit-video';

/**
 * Bumped when a SCORM reader changes what it produces: every package is read again.
 * s3: pictures of picture-only units (vision), narration (speech), Captivate reader.
 * s4: videos inside packages (speech and screen through the video pipeline, or a sidecar caption file).
 * s5: script-data courses (`window.COURSE = {…}` and inline-script data), loader pages, video scripts,
 *     guides and caption files inside the package; blobs and markup never reach a chunk.
 */
export const SCORM_READER_VERSION = 's5';

/** The authoring tool, detected statically from file names and data markers (doc 08 step 1). */
export type ScormTool =
  | 'storyline' | 'rise' | 'h5p' | 'captivate' | 'ispring' | 'lectora' | 'video' | 'hosted' | 'html' | 'script-data';

/** One place a learner can be sent to: a slide, page, lesson or AU. */
export interface ScormUnit {
  scoId: string;
  scoTitle: string | null;
  kind: ScormUnitKind;
  /** 1-based position in the SCO as the player shows it (quiz slides keep their numbers). */
  index: number;
  title: string | null;
  /** The tool's own id (Storyline slide id, Rise lesson id). */
  toolRef?: string | null;
  blocks: VisibleBlock[];
  /** Picture and sound files the unit shows or plays (package paths), for the vision / speech step. */
  media?: { images: string[]; audio: string[] };
  /** Video files the unit shows (package paths) and their caption files, for the video step. */
  videos?: UnitVideo[];
  /** Its video gave text: the unit is not "pictures only" (its poster picture is not sent). */
  videoRead?: boolean;
  /** Its pictures turned out to be a quiz screen: left out (counted as a quiz part). */
  quiz?: boolean;
  /** The package file the unit was read from (HTML reader: the page). Not part of the locator. */
  source?: string;
  /**
   * The page only shows a loading placeholder ("Loading course…", "Enable
   * JavaScript": `placeholder`, its text is never read) or a few words while
   * its own scripts draw the course (`short`). Either way it never makes a
   * package readable on its own.
   */
  loader?: 'placeholder' | 'short' | null;
  /**
   * Text that sits at a place inside the unit: a video script's window
   * (`media_start_seconds` / `media_end_seconds`) or a guide's page
   * (`page_number`). Added to the unit's locator; heading = the unit's title.
   */
  parts?: Array<{ blocks: VisibleBlock[]; at: Record<string, number> }>;
}

/** What a tool reader returns. */
export interface ReaderOutput {
  /** False when the tool's data could not be found or parsed: the generic reader takes over. */
  found: boolean;
  units: ScormUnit[];
  /** Plain-words notes that make the read partial (e.g. "2 H5P items of a kind the tutor can't read yet were skipped."). */
  partialReasons: string[];
}

export interface ReaderContext {
  files: PackageFiles;
  /** The SCO the tool's content belongs to. */
  sco: ManifestSco;
  tally: QuizTally;
  /** Generic reader only: the SCO is the package's only one and lists no files, so read its other pages too. */
  siblingPages?: boolean;
}
