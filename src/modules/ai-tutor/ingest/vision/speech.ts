/**
 * The one way the tutor's ingestion transcribes speech — video sound-track
 * parts and SCORM narration files alike (video research 2026-12-12):
 * `AI_TRANSCRIBE_MODEL` (ElevenLabs Scribe) twice, since hosts occasionally
 * answer HTTP 200 with a bad reply, then `AI_TRANSCRIBE_FALLBACK_MODEL` pinned
 * to its one host. Every reply passes `checkTranscription` before it is used.
 * Only the audio bytes leave the server; `AiClientService` adds the ZDR policy
 * and logs usage under the caller's feature and org.
 */
import type { Logger } from '@nestjs/common';

import type { AppConfig } from '@/config/configuration';
import type { AiClientService } from '@/modules/ai/ai-client.service';
import type { AiUsageContext } from '@/modules/ai/ai-usage.repository';

import { checkTranscription } from '../video/transcript';
import type { Word } from '../video/video.types';

export type SpeechModels = Pick<AppConfig['ai']['tutorVideo'], 'transcribeModel' | 'transcribeFallbackModel' | 'transcribeFallbackProvider'>;

/**
 * Transcribe one MP3 (`seconds` long). Words with times relative to its
 * start, and the model that heard them; null when every attempt failed.
 * 3 × 90 s stays inside a 5-minute job.
 */
export async function transcribeChecked(
  ai: Pick<AiClientService, 'transcribe'>,
  models: SpeechModels,
  input: { audioBase64: string; seconds: number; usage: AiUsageContext; what: string },
  logger?: Pick<Logger, 'warn'>,
): Promise<{ words: Word[]; model: string } | null> {
  const attempts = [
    { model: models.transcribeModel },
    { model: models.transcribeModel },
    { model: models.transcribeFallbackModel, provider: { only: [models.transcribeFallbackProvider], allow_fallbacks: false } },
  ];
  for (const a of attempts) {
    const json = await ai.transcribe({ ...a, audioBase64: input.audioBase64, format: 'mp3', timeoutMs: 90_000, usage: input.usage });
    if (json === null) continue;
    const check = checkTranscription(json, input.seconds);
    if (check.ok) return { words: check.words, model: a.model };
    logger?.warn(`Transcription of ${input.what} by ${a.model} rejected: ${check.why}.`);
  }
  return null;
}
