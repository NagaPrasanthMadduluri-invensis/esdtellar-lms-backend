import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AppConfig } from '@/config/configuration';

import {
  AiUsageRepository,
  usageFromResponse,
  type AiUsageContext,
} from './ai-usage.repository';

export interface AiJsonSchema {
  name: string;
  schema: Record<string, unknown>;
}

/** One part of a multimodal user message (text, or an image as a data URL). */
export type AiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface AiCompletionParams {
  system: string;
  /** Text, or text and image parts (frames of a lesson video). */
  user: string | AiContentPart[];
  /** When set, the model is asked for structured JSON matching this schema. */
  jsonSchema?: AiJsonSchema;
  maxTokens?: number;
  /** Per-call timeout; defaults to AI_TIMEOUT_MS. The deep report needs minutes. */
  timeoutMs?: number;
  /** Per-call model; defaults to AI_MODEL. */
  model?: string;
  /** OpenRouter's unified reasoning effort, for models that support it. */
  reasoningEffort?: 'low' | 'medium' | 'high';
  /**
   * Sampling temperature; defaults to 0.4. `null` sends none: most current
   * ZDR endpoints (GPT-6, Claude 5.5, Gemini 3.6+) reject the parameter, and
   * with `require_parameters` that is a 404 (model research 2026-12-12).
   */
  temperature?: number | null;
  /**
   * OpenRouter's reasoning object as-is, for models whose "off" switch differs
   * by vendor: `{ effort: 'none' }` (OpenAI), `{ enabled: false }` (Anthropic),
   * `{ effort: 'minimal' }` (Gemini). Wins over `reasoningEffort`.
   */
  reasoning?: { effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high'; enabled?: boolean };
  /**
   * Whom the call is for, for the cost ledger (0124). Recorded after the call
   * from OpenRouter's reported usage; never part of the request to the model.
   */
  usage?: AiUsageContext;
}

export interface AiTranscriptionParams {
  model: string;
  /** The audio bytes, base64 (MP3). Nothing else about the lesson or anyone is sent. */
  audioBase64: string;
  format: 'mp3';
  /**
   * Extra routing on top of AI_PROVIDER_POLICY (which always applies and
   * cannot be loosened here), e.g. `{ only: ['deepinfra'], allow_fallbacks: false }`.
   */
  provider?: { only?: string[]; allow_fallbacks?: boolean };
  timeoutMs?: number;
  usage?: AiUsageContext;
}

/**
 * The OpenRouter client (spec ai-insights.md Wave 1).
 *
 * The ONE place that talks to an external model. Three invariants:
 *
 *  - **OFF by default.** With `ai.enabled` false or no API key it makes no call
 *    and returns null, so an unconfigured or un-enabled deployment spends
 *    nothing and sends nothing out (the same warn-and-degrade shape as email/R2).
 *  - **Never throws.** A recommendation is best-effort (§8.4); a model timeout,
 *    an HTTP error or malformed JSON returns null, never a 500 into a request.
 *  - **PII-agnostic.** It only sends the prompt it is handed. Keeping personal
 *    data out of that prompt is the feature layer's job, reviewed as its own
 *    boundary (spec §7); this layer must not be where PII leaks in.
 *
 * No SDK: OpenRouter's chat-completions endpoint is one HTTPS POST, the same
 * reasoning that put SESv2 and the Gmail API over `fetch` rather than a client
 * library.
 */
/**
 * OpenRouter routing policy sent with EVERY request. Not configurable on
 * purpose: the AI Terms and the DPA promise customers that no model host
 * stores prompts or trains on them, and an environment variable that could
 * quietly turn that off would make the contract untrue.
 *
 *  - `zdr: true`              only Zero Data Retention endpoints may serve it;
 *  - `data_collection: deny`  never a host that stores or trains on prompts;
 *  - `require_parameters`     only hosts that honour every request parameter,
 *                             so structured JSON output is never silently
 *                             dropped by a host that ignores `response_format`.
 *
 * If no eligible host serves the configured model, OpenRouter answers with an
 * error and the client returns null (AI degrades, data never leaves to an
 * ineligible host). Check eligibility with GET /api/v1/endpoints/zdr before
 * changing AI_MODEL. See BACKEND_STRUCTURE.md §10.58 and the contract pack's
 * AI Terms (08).
 */
export const AI_PROVIDER_POLICY = Object.freeze({
  zdr: true,
  data_collection: 'deny' as const,
  require_parameters: true,
});

@Injectable()
export class AiClientService {
  private readonly logger = new Logger('AiClient');

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly usageLedger?: AiUsageRepository,
  ) {}

  private get cfg(): AppConfig['ai'] {
    return this.config.getOrThrow<AppConfig['ai']>('ai');
  }

  /** True only when the feature is switched on AND a key is present. */
  isEnabled(): boolean {
    const { enabled, apiKey } = this.cfg;
    return enabled && apiKey.length > 0;
  }

  /** The configured model id, for stamping stored insights. */
  get model(): string {
    return this.cfg.model;
  }

  /** The model for the deep Learning report (AI_REPORT_MODEL). */
  get reportModel(): string {
    return this.cfg.reportModel;
  }

  /**
   * One chat completion. Returns the assistant's text, or null when disabled or
   * on any failure. When `jsonSchema` is given the model is asked for structured
   * JSON (the raw string is returned for the caller to parse, or use
   * `completeJson`).
   */
  async complete(params: AiCompletionParams): Promise<string | null> {
    if (!this.isEnabled()) {
      this.logger.debug('AI disabled — skipping completion.');
      return null;
    }
    const cfg = this.cfg;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? cfg.timeoutMs);
    try {
      const body: Record<string, unknown> = {
        model: params.model ?? cfg.model,
        messages: [
          { role: 'system', content: params.system },
          { role: 'user', content: params.user },
        ],
        max_tokens: params.maxTokens ?? cfg.maxOutputTokens,
        provider: AI_PROVIDER_POLICY,
        // Ask OpenRouter to report tokens and cost, for the ledger.
        usage: { include: true },
      };
      if (params.temperature !== null) body.temperature = params.temperature ?? 0.4;
      if (params.reasoning) body.reasoning = params.reasoning;
      else if (params.reasoningEffort) body.reasoning = { effort: params.reasoningEffort };
      if (params.jsonSchema) {
        body.response_format = {
          type: 'json_schema',
          json_schema: {
            name: params.jsonSchema.name,
            strict: true,
            schema: params.jsonSchema.schema,
          },
        };
      }

      const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
          // OpenRouter dashboard attribution — product origin and name only,
          // never anything that identifies a learner.
          'HTTP-Referer': this.config.get<string>('clientOrigin') ?? '',
          'X-Title': cfg.appTitle,
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        this.logger.warn(
          `OpenRouter ${response.status}: ${detail.slice(0, 300)}`,
        );
        return null;
      }

      const json = (await response.json()) as {
        choices?: { message?: { content?: unknown }; finish_reason?: unknown }[];
      };
      this.recordUsage(params, json, String(body.model));
      // A reply cut off by the token cap is never parsed: half a JSON object
      // can still "repair" into a wrong answer.
      if (params.jsonSchema && json?.choices?.[0]?.finish_reason === 'length') {
        this.logger.warn(`AI reply hit max_tokens (${String(body.model)}); discarded.`);
        return null;
      }
      const content = json?.choices?.[0]?.message?.content;
      return typeof content === 'string' ? content : null;
    } catch (error) {
      this.logger.warn(
        `AI call failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Speech to text through OpenRouter's `/audio/transcriptions`
   * (`verbose_json`, word + segment timestamps; no language, no temperature:
   * the language is detected, and most ZDR hosts reject a temperature).
   * Returns the parsed JSON body, or null when disabled or on any failure —
   * the caller validates the shape (hosts have returned HTTP 200 with no words).
   */
  async transcribe(params: AiTranscriptionParams): Promise<unknown> {
    if (!this.isEnabled()) return null;
    const cfg = this.cfg;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 120_000);
    try {
      const body = {
        model: params.model,
        input_audio: { data: params.audioBase64, format: params.format },
        response_format: 'verbose_json',
        timestamp_granularities: ['word', 'segment'],
        // The fixed policy is spread LAST so an extra can never switch it off.
        provider: { ...(params.provider ?? {}), ...AI_PROVIDER_POLICY },
        usage: { include: true },
      };
      const response = await fetch(`${cfg.baseUrl}/audio/transcriptions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': this.config.get<string>('clientOrigin') ?? '',
          'X-Title': cfg.appTitle,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        this.logger.warn(`Transcription ${response.status} (${params.model}): ${detail.slice(0, 300)}`);
        return null;
      }
      const json: unknown = await response.json();
      this.recordUsage({ system: '', user: '', usage: params.usage }, json, params.model);
      return json;
    } catch (error) {
      this.logger.warn(`Transcription failed (${params.model}): ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Best-effort ledger write; a failure is logged, never thrown. */
  private recordUsage(params: AiCompletionParams, json: unknown, model: string): void {
    if (!params.usage || !this.usageLedger) return;
    const usage = usageFromResponse(json, model);
    if (!usage) return;
    this.usageLedger.record(params.usage, usage).catch((error: unknown) => {
      this.logger.warn(
        `AI usage not recorded: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /**
   * Like `complete`, but parses the result as JSON. Returns null on a failed
   * call or unparseable content. Tolerates a model that wraps its JSON in prose
   * or a code fence by extracting the first balanced object.
   */
  async completeJson<T>(params: AiCompletionParams): Promise<T | null> {
    const text = await this.complete(params);
    if (!text) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      const match = text.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          return JSON.parse(match[0]) as T;
        } catch {
          /* fall through */
        }
      }
      this.logger.warn('AI returned content that was not valid JSON.');
      return null;
    }
  }
}
