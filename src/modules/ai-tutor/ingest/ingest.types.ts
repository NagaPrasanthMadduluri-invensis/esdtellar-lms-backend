/**
 * Shapes passed between the AI tutor's ingestion steps (v2 docs/ai-tutor/02 §1):
 * extract → quarantine → chunk → embed → write. Pure data, no behaviour.
 */
import type { TutorContentType } from '@/common/tutor-content';

import type { ReadFacts } from './vision/vision.types';

/** What kind of text a block is. code/list/table are never split (02 §2). */
export type BlockKind = 'paragraph' | 'code' | 'list' | 'table' | 'cue';

/** One normalised piece of extracted text with its citation locator. */
export interface Block {
  text: string;
  /** Exactly one citation target; blocks with equal locators form one unit. */
  locator: Record<string, unknown>;
  /** The section / page heading it sits under (stored in `ai_content_chunks.heading`). */
  heading?: string | null;
  kind: BlockKind;
}

/** A searchable chunk, ready to embed and write. */
export interface Chunk {
  text: string;
  locator: Record<string, unknown>;
  heading: string | null;
  tokenCount: number;
  /** Holds instruction-like lines (doc 04 §6.3); kept, but tagged. */
  suspicious: boolean;
}

/** What an extractor returns. */
export interface Extraction {
  blocks: Block[];
  /** Pages / sections dropped by the answer-key quarantine (02 §9). */
  quarantinedBlocks: number;
  /** Reasons the asset was read only in part, in plain words. */
  partialReasons: string[];
  /** Units that need vision/OCR (phase 2) — PDF pages without a text layer. */
  needsVision?: number;
  /** First sentence of the status reason (SCORM: "Read 24 of 31 slides (Storyline)."). */
  summary?: string;
  /** Replaces the default "Left out N sections …" sentence (SCORM: "Left out 10 quiz questions."). */
  leftOutReason?: string | null;
  /** Nothing here can be read (content on another site, no text at all): status 'unsupported'. */
  unsupportedReason?: string;
  /** Why nothing is left when everything was quarantined. */
  emptyReason?: string;
  /** Why nothing is there when nothing was left out (default "There is no text in it to read."). */
  noTextReason?: string;
  /** Plain sentences added to the status reason that do NOT make the read partial ("3 pages were read from their pictures …"). */
  notes?: string[];
  /** What was read by vision / transcription and what is still unread (ai_content_sources.read_facts). */
  facts?: ReadFacts;
}

/** Final source statuses (CHECK constraint in 0125). */
export type SourceStatus =
  | 'queued' | 'running' | 'ready' | 'partial' | 'failed'
  | 'skipped_too_large' | 'unsupported' | 'empty';

export type { TutorContentType };
