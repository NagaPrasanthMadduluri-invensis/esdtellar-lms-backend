/**
 * Shapes and wording for reading pictures (vision) and narration (speech)
 * inside course content: image lessons and files, pictures in articles,
 * scanned and chart pages of PDFs, picture-only SCORM slides and the
 * narration audio packages carry. See docs-notes/INGEST-NOTES.md "Pictures,
 * scans and narration".
 */

/**
 * Bumped when the picture or narration reading changes what it produces. Part
 * of the cache names (old cached reads are not reused) and of the
 * source_version of image files (every image is read again).
 */
export const VISION_READER_VERSION = 'p1';

/** ai_asset_cache names (model column = 'static'; the model is part of the extractor name). */
export const VISION_CACHE = {
  /** One picture, keyed `picture:<sha256 of the bytes>`. */
  picture: (model: string) => `picture@${VISION_READER_VERSION}|${model}`,
  /** One narration file, keyed `speech:<sha256 of the bytes>`. */
  narration: `narration@${VISION_READER_VERSION}`,
} as const;

/** The ledger feature every picture and narration call is logged under (content-owner org). */
export const VISION_USAGE_FEATURE = 'tutor_ingest_vision';

/** Pictures per vision call (each labelled "Picture N"). */
export const PICTURES_PER_BATCH = 6;

/** What the vision model saw in one picture, cleaned. */
export interface PictureNote {
  /** slide | chart | diagram | table | photo | screenshot | scan | other */
  kind: string;
  /** Visible text, verbatim, line breaks kept (invisible characters removed). */
  text: string;
  /** A short factual description of what is not text ('' for a picture of text only). */
  visual: string;
}

/** Why a picture or a narration file was not read. */
export type UnreadWhy =
  /** Reading pictures is switched off (TUTOR_VISION_ENABLED). */
  | 'off'
  /** The org's monthly allowance is used up. */
  | 'budget'
  /** Over the per-asset count limit. */
  | 'limit'
  /** Over the byte or pixel limit, or too long. */
  | 'too_large'
  /** A format the model cannot take (SVG, BMP, TIFF …) or a file that is not a picture / sound. */
  | 'format'
  /** The model call failed or its reply was unusable; tried again tonight. */
  | 'failed'
  /** Not reached in this job's time budget; the next job carries on. */
  | 'later'
  /** ffmpeg / the PDF renderer is not available on this server. */
  | 'not_set_up'
  /** The file is missing from the package or storage. */
  | 'missing'
  /** A video inside a package, while reading videos is switched off (TUTOR_VIDEO_ENABLED). */
  | 'video_off';

export type PictureOutcome = { ok: true; note: PictureNote } | { ok: false; why: UnreadWhy };
export type NarrationOutcome = { ok: true; text: string; seconds: number; truncated: boolean } | { ok: false; why: UnreadWhy };

export interface PictureRequest {
  /** Caller's id for the result (a path, a page number …). */
  id: string;
  bytes: Buffer;
}

export interface NarrationRequest {
  id: string;
  bytes: Buffer;
  /** The file name, for its extension (mp3, m4a, wav …). */
  name: string;
}

/**
 * The model-backed readers an extractor is handed. Implemented by
 * `TutorVisionService`; unit specs pass fakes. Never throws.
 */
export interface MediaReader {
  /** Whether pictures may be read at all (switch on, AI on). */
  readonly picturesOn: boolean;
  pictures(items: PictureRequest[]): Promise<Map<string, PictureOutcome>>;
  narration(items: NarrationRequest[]): Promise<Map<string, NarrationOutcome>>;
}

/**
 * What a read did with pictures and narration, stored on the source
 * (`ai_content_sources.read_facts`) for the readiness view.
 */
export interface ReadFacts {
  /** Units (pages, slides, pictures) read with the vision model. */
  vision: number;
  /** Narration files (or units with narration) transcribed. */
  speech: number;
  /** Pictures / pages / narration files still unread. */
  unread: number;
  /** The main reason they are unread, when any are. */
  unreadWhy: UnreadWhy | null;
  /**
   * The nightly reconcile reads the source again: 'off' only once pictures are
   * switched on, 'video_off' only once videos are.
   */
  retry: 'off' | 'budget' | 'failed' | 'video_off' | null;
  /** Some items were not reached in this job's time budget: the next job carries on. */
  pending: boolean;
  /** Videos inside a package read (speech and screen, or their caption file). */
  videos?: number;
}

export const NO_FACTS: ReadFacts = { vision: 0, speech: 0, unread: 0, unreadWhy: null, retry: null, pending: false };

/** Which unread reason wins when several apply (the one an admin can act on first). */
const WHY_ORDER: UnreadWhy[] = ['off', 'video_off', 'not_set_up', 'budget', 'failed', 'later', 'limit', 'too_large', 'format', 'missing'];

/** Combine unread reasons: the most actionable one, and whether a retry is due. */
export function factsOf(vision: number, speech: number, unread: UnreadWhy[]): ReadFacts {
  const why = WHY_ORDER.find((w) => unread.includes(w)) ?? null;
  const retry = unread.includes('budget') ? 'budget' : unread.includes('failed') ? 'failed' : unread.includes('off') ? 'off'
    : unread.includes('video_off') ? 'video_off' : null;
  return { vision, speech, unread: unread.length, unreadWhy: why, retry, pending: unread.includes('later') };
}

/** Plain words for why N items were not read ("3 pictures weren't read: …"). */
export const UNREAD_WORDS: Record<UnreadWhy, string> = {
  off: 'reading pictures and narration is switched off on this server',
  budget: "your organization's monthly allowance for reading pictures, videos and narration is used up; they are read next month",
  limit: 'the tutor reads a limited number of them per item',
  too_large: 'they are larger than the tutor reads',
  format: "they are in a format the tutor can't read",
  failed: "the picture reader couldn't read them this time; they are tried again tonight",
  later: 'they are still being read',
  not_set_up: "reading them isn't set up on this server yet",
  missing: 'their files are missing',
  video_off: 'reading videos is switched off on this server',
};

export const VISION_STATUS = {
  /** Progress, while a job reads pictures (source 'running'). */
  progress: (done: number, total: number, what: string) =>
    `Reading ${what} with the AI picture reader: ${done} of ${total} done. This takes a few minutes.`,
  switchedOff: "Reading pictures is switched off on this server, so the tutor can't read this image yet.",
  imageRead: 'Read by the AI picture reader: the text on the picture and a short description.',
  imageNoText: 'Read by the AI picture reader: a short description (no text on the picture).',
  imageFailed: "The picture reader couldn't read this image this time; it is tried again tonight.",
  imageFormat: "This image is in a format the tutor can't read (use PNG, JPEG, WebP or GIF).",
  imagePixels: (mp: number) => `This image is larger than the ${mp} megapixels the tutor reads. Upload a smaller copy.`,
  budget: (usd: number) =>
    `Your organization's monthly allowance for reading pictures, videos and narration (US$${usd}) is used up. The tutor will read this image next month.`,
  /** Stable prefix: the nightly reconcile finds budget-held images by it. */
  budgetPrefix: "Your organization's monthly allowance for reading pictures",
  leftOut: 'Left out: the picture looks like an answer key, solutions, rubric or instructor notes.',
} as const;
