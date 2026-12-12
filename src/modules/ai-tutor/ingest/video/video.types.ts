/**
 * Shapes and constants for reading a video or audio file without captions:
 * its speech (transcription) and what is on screen (keyframes described by a
 * vision model). See docs-notes/INGEST-NOTES.md "Videos without captions".
 */

/**
 * Bumped when the reader changes what it produces. Part of `source_version`
 * (every caption-free video is re-read) and of the cache names below (old
 * cached reads are not reused).
 */
export const VIDEO_READER_VERSION = 'v1';

/** ai_asset_cache `extractor` names (model column = 'static'). */
export const VIDEO_CACHE = {
  /** The finished read: sentences + frame notes + facts. */
  read: `video-read@${VIDEO_READER_VERSION}`,
  /** The prepare step's plan, and the job state. */
  plan: `video-plan@${VIDEO_READER_VERSION}`,
  /** One audio part's words. */
  part: (index: number) => `video-part@${VIDEO_READER_VERSION}#${index}`,
  /** One batch of frame notes. */
  batch: (index: number) => `video-frames@${VIDEO_READER_VERSION}#${index}`,
  /** LIKE patterns for the intermediate rows of one video. */
  partPattern: `video-part@${VIDEO_READER_VERSION}#%`,
  batchPattern: `video-frames@${VIDEO_READER_VERSION}#%`,
} as const;

/** Frames per vision call (each labelled "Frame at MM:SS"). */
export const FRAMES_PER_BATCH = 8;
/** At most this many keyframes per hour of video (evenly spread when more change). */
export const FRAMES_PER_HOUR = 240;
/** A conservative US$ per video-hour (speech + frames), for the budget check before reading. */
export const ESTIMATED_USD_PER_HOUR = 0.55;
/** Below either, the sound track is treated as having no speech (music, jingles, silence). */
export const MIN_SPEECH_WORDS = 10;
export const MIN_WORDS_PER_MINUTE = 3;

/** The ledger feature every model call of this reader is logged under (content-owner org). */
export const VIDEO_USAGE_FEATURE = 'tutor_ingest_video';

/** One spoken word, seconds from the start of the video. */
export interface Word {
  text: string;
  start: number;
  end: number;
}

/** A sentence (or a cut-off stretch of words), seconds from the start of the video. */
export interface Sentence {
  start: number;
  end: number;
  text: string;
}

/** What the vision model saw in one keyframe. */
export interface FrameNote {
  /** Seconds from the start (the keyframe's own time, never the model's). */
  t: number;
  /** slide | code | terminal | diagram | ui | person | other */
  kind: string;
  /** Visible text, verbatim, line breaks kept. */
  text: string;
  /** A short description of what is not text ('' for a text-only frame). */
  visual: string;
}

/** The plan written by the prepare job, and the state of the whole read. */
export interface VideoPlan {
  state: 'preparing' | 'prepared' | 'failed' | 'blocked';
  /** Prepare attempts so far (the ffmpeg pass is retried twice, then 'failed'). */
  attempts: number;
  startedAt: string;
  preparedAt?: string;
  /** The content owner's org: whom the read is charged to. */
  organizationId: number;
  /** The R2 object read (the first lesson that asked). */
  sourceKey: string;
  media: 'video' | 'audio';
  /** Where the audio parts and keyframe JPEGs are kept until the read is assembled. */
  storagePrefix: string;
  durationSeconds?: number;
  /** Seconds actually read (≤ the configured maximum). */
  readSeconds?: number;
  truncated?: boolean;
  hasAudio?: boolean;
  hasVideo?: boolean;
  partSeconds?: number;
  overlapSeconds?: number;
  parts?: number;
  /** Keyframe times, seconds, ascending. */
  frames?: number[];
  batches?: number;
  /** 'failed' / 'blocked': the plain reason and the source status to record. */
  reason?: string;
  status?: 'failed' | 'unsupported';
  /** Nights the reconcile has retried parts that could not be read. */
  retryNights?: number;
}

/** One stored audio part. */
export type PartResult = { ok: true; words: Word[]; model: string } | { ok: false };
/** One stored batch of frame notes. */
export type BatchResult = { ok: true; notes: FrameNote[] } | { ok: false };

/** The finished read, cached by content. */
export interface VideoRead {
  media: 'video' | 'audio';
  sentences: Sentence[];
  frames: FrameNote[];
  durationSeconds: number;
  readSeconds: number;
  truncated: boolean;
  hasAudio: boolean;
  hasVideo: boolean;
  /** Words heard in total (after stitching), for the no-speech rule. */
  words: number;
  partsFailed: number;
  partsTotal: number;
  batchesFailed: number;
  batchesTotal: number;
}

/** Jobs. */
export const VIDEO_QUEUES = {
  prepare: 'tutor-video-prepare',
  transcribe: 'tutor-video-transcribe',
  frames: 'tutor-video-frames',
  assemble: 'tutor-video-assemble',
} as const;

export type VideoQueueName = (typeof VIDEO_QUEUES)[keyof typeof VIDEO_QUEUES];

export interface VideoJob {
  /** The cache key of the video's bytes (see `videoCacheKey`). */
  key: string;
  /** transcribe: part index; frames: batch index. */
  index?: number;
}

/** "04:15", or "1:04:15" past the hour — the same clock the citations show. */
export { clockLabel as clock } from '@/common/tutor-content';

/** Inverse of `clock` ("04:15" / "1:04:15" → seconds), or null. */
export function parseClock(label: string): number | null {
  const m = /^\s*(?:(\d+):)?(\d{1,3}):(\d{2})(?:\.\d+)?\s*$/.exec(label);
  if (!m) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
