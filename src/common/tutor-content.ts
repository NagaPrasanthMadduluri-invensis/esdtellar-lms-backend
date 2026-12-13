/**
 * Shared vocabulary of the AI tutor's content index (v2 docs/ai-tutor/02, 03).
 * Pure: the indexer writes these shapes, the tutor reads them back and turns
 * them into citation labels and viewer deep links. One definition so the two
 * sides can never disagree.
 */

/** What a chunk came from. Maps to the viewer that can open it. */
export const TUTOR_CONTENT_TYPES = [
  'video', 'audio', 'scorm', 'pdf', 'slides', 'article', 'image', 'document',
] as const;
export type TutorContentType = (typeof TUTOR_CONTENT_TYPES)[number];

/** Where in the asset a chunk sits. One shape per content type. */
export type TutorLocator =
  | { start_seconds: number; end_seconds: number }                       // video, audio
  | { page_number: number; section_heading?: string | null }             // pdf, document
  | { slide_number: number; slide_title?: string | null; sco_id?: string | null } // slides
  | ScormLocator                                                          // scorm
  | { heading_anchor_id: string | null; section_title?: string | null; paragraph_index?: number } // article
  | { asset_id: string; image_caption?: string | null };                 // image

/**
 * Kinds of place inside a SCORM / xAPI package (v2 docs/ai-tutor/08 "Citations"):
 * a Storyline or H5P slide, an HTML page or H5P book page, a Rise lesson, a
 * block, a cmi5 assignable unit; in a script-data course (custom players that
 * keep the course as data, `window.COURSE = {…}`) a module, a screen, a
 * video script and a guide (a PDF in the package's resources folder).
 */
export const SCORM_UNIT_KINDS = ['slide', 'page', 'lesson', 'block', 'au', 'module', 'screen', 'video', 'guide'] as const;
export type ScormUnitKind = (typeof SCORM_UNIT_KINDS)[number];

/**
 * Where a SCORM chunk sits. The package cannot be opened at a given slide from
 * outside yet, so a citation only NAMES the place ("Go to slide 7 in the course
 * window"); it never pretends to jump. `tool_ref` is the authoring tool's own
 * id (Storyline slide id, Rise lesson id), kept for a future deep link.
 */
export interface ScormLocator {
  package_id: number;
  sco_id: string;
  sco_title: string | null;
  unit_kind: ScormUnitKind;
  /** 1-based, in the order the learner meets it inside the SCO. */
  unit_index: number;
  unit_title: string | null;
  /** storyline | rise | h5p | html | captivate | ispring | lectora | video | script-data. */
  tool: string;
  tool_ref?: string | null;
  /**
   * A video inside the unit: the window of it this chunk holds (whole
   * seconds from the video's start). Absent for the unit's own text.
   */
  media_start_seconds?: number;
  media_end_seconds?: number;
  /** A guide (PDF) inside the package: the page of it this chunk holds. */
  page_number?: number;
}

const UNIT_WORD: Record<ScormUnitKind, string> = {
  slide: 'Slide', page: 'Page', lesson: 'Lesson', block: 'Block', au: 'Part',
  module: 'Module', screen: 'Screen', video: 'Video', guide: 'Guide',
};

/** Stable asset references (`ai_content_sources.asset_ref`). */
export const assetRef = {
  lessonBody: (lessonId: number) => `lesson:${lessonId}:body`,
  lessonCaptions: (lessonId: number) => `lesson:${lessonId}:captions`,
  lessonDocument: (lessonId: number) => `lesson:${lessonId}:document`,
  resource: (resourceId: number) => `resource:${resourceId}`,
  courseResource: (resourceId: number) => `course_resource:${resourceId}`,
};

/** 255 → "04:15"; 3725 → "1:02:05". */
export function clockLabel(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`;
}

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/**
 * The format-aware citation label (doc 04 §2): [04:15], [Page 4], [Slide 3],
 * [Section: Core concepts], [Image: Escalation flow], and inside a SCORM
 * package [Slide 7: Escalation steps], [Lesson 3: Data privacy], and a video
 * inside one [Video at 01:24 in Welcome] (the unit's title, else "Page 1"), a script-data course's
 * [Screen 12: Replying to all], [Module 2: Meetings], [Video 1: Welcome] and a guide's page
 * [Guide 2: Email checklist, page 3]. Built by the server from
 * the stored locator, never typed by the model.
 */
export function citationLabel(contentType: string, locator: Record<string, unknown>): string {
  const num = (k: string) => (typeof locator[k] === 'number' ? (locator[k] as number) : null);
  const str = (k: string) => (typeof locator[k] === 'string' && (locator[k] as string).trim() ? (locator[k] as string).trim() : null);
  switch (contentType) {
    case 'video':
    case 'audio': {
      const start = num('start_seconds');
      return start === null ? 'Video' : clockLabel(start);
    }
    case 'pdf':
    case 'document': {
      const page = num('page_number');
      return page === null ? 'Document' : `Page ${page}`;
    }
    case 'scorm': {
      const kind = str('unit_kind') as ScormUnitKind | null;
      const index = num('unit_index');
      if (kind && kind in UNIT_WORD && index !== null) {
        const title = str('unit_title');
        const at = num('media_start_seconds');
        if (at !== null) return `Video at ${clockLabel(at)} in ${title ? clip(title, 40) : `${UNIT_WORD[kind]} ${index}`}`;
        const page = num('page_number');
        if (kind === 'guide' && page !== null) return `${UNIT_WORD[kind]} ${index}${title ? `: ${clip(title, 40)}` : ''}, page ${page}`;
        return title ? `${UNIT_WORD[kind]} ${index}: ${clip(title, 40)}` : `${UNIT_WORD[kind]} ${index}`;
      }
      const slide = num('slide_number');
      return slide === null ? (str('slide_title') ? clip(str('slide_title')!, 40) : 'Course module') : `Slide ${slide}`;
    }
    case 'slides': {
      const slide = num('slide_number');
      return slide === null ? (str('slide_title') ? clip(str('slide_title')!, 40) : 'Course module') : `Slide ${slide}`;
    }
    case 'article': {
      const title = str('section_title');
      return title ? `Section: ${clip(title, 40)}` : 'Article';
    }
    case 'image': {
      const caption = str('image_caption');
      return caption ? `Image: ${clip(caption, 40)}` : 'Image';
    }
    default:
      return 'Lesson';
  }
}

/** Rough token count for budgeting (≈ 4 characters a token for English). */
export function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
