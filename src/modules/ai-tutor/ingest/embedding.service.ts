import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AppConfig } from '@/config/configuration';
import { AI_PROVIDER_POLICY } from '@/modules/ai/ai-client.service';
import { AiUsageRepository, usageFromResponse, type AiUsageContext } from '@/modules/ai/ai-usage.repository';

/** Inputs per request (OpenRouter accepts arrays; kept small for timeouts). */
export const EMBED_BATCH = 64;

/**
 * Text embeddings for the AI tutor (v2 docs/ai-tutor/02 §1 step 8), through
 * OpenRouter's `/embeddings` endpoint with the same ZDR routing policy as every
 * other model call (`AI_PROVIDER_POLICY`, BACKEND_STRUCTURE §10.58).
 *
 * Same invariants as `AiClientService`: OFF unless `ai.enabled` and a key are
 * set; NEVER throws — any failure returns null and the caller falls back to
 * keyword search; sends only the texts it is handed (course content at
 * ingestion, the learner's question at answer time). Each request's usage is
 * written to the cost ledger under the caller's `usage` context.
 */
@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger('TutorEmbeddings');

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly usageLedger?: AiUsageRepository,
  ) {}

  private get cfg(): AppConfig['ai'] {
    return this.config.getOrThrow<AppConfig['ai']>('ai');
  }

  /** The configured model id, or null when none is usable. */
  get model(): string | null {
    const m = this.cfg.embeddingModel;
    return m && m.toUpperCase() !== 'TBD' ? m : null;
  }

  get dimensions(): number {
    return this.cfg.embeddingDims;
  }

  /** True when a call would be made at all. */
  isEnabled(): boolean {
    const { enabled, apiKey } = this.cfg;
    return enabled && apiKey.length > 0 && this.model !== null;
  }

  /**
   * One vector per text, in order — or null when disabled or when ANY batch
   * fails (a partial set of vectors would mix searchable and unsearchable
   * chunks without anyone knowing which).
   */
  async embed(texts: string[], usage: AiUsageContext): Promise<number[][] | null> {
    if (!this.isEnabled() || texts.length === 0) return texts.length === 0 ? [] : null;
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = await this.request(texts.slice(i, i + EMBED_BATCH), usage);
      if (!batch) return null;
      out.push(...batch);
    }
    return out;
  }

  private async request(input: string[], usage: AiUsageContext): Promise<number[][] | null> {
    const cfg = this.cfg;
    const model = this.model!;
    const dims = cfg.embeddingDims;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    try {
      const body: Record<string, unknown> = {
        model,
        input,
        provider: AI_PROVIDER_POLICY,
        usage: { include: true },
      };
      if (dims > 0) body.dimensions = dims;
      const response = await fetch(`${cfg.baseUrl}/embeddings`, {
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
        this.logger.warn(`Embeddings ${response.status}: ${detail.slice(0, 300)}`);
        return null;
      }
      const json = (await response.json()) as { data?: { embedding?: unknown; index?: number }[] };
      this.record(usage, json, model);
      const data = Array.isArray(json?.data) ? [...json.data] : [];
      if (data.length !== input.length) {
        this.logger.warn(`Embeddings: expected ${input.length} vectors, got ${data.length}.`);
        return null;
      }
      data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors: number[][] = [];
      for (const d of data) {
        const e = d.embedding;
        if (!Array.isArray(e) || !e.every((x) => typeof x === 'number' && Number.isFinite(x))) {
          this.logger.warn('Embeddings: a vector was missing or not numeric.');
          return null;
        }
        if (dims > 0 && e.length !== dims) {
          this.logger.warn(`Embeddings: got ${e.length} dimensions, the index stores ${dims}.`);
          return null;
        }
        vectors.push(e as number[]);
      }
      return vectors;
    } catch (error) {
      this.logger.warn(`Embeddings call failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private record(usage: AiUsageContext, json: unknown, model: string): void {
    if (!this.usageLedger) return;
    const numbers = usageFromResponse(json, model);
    if (!numbers) return;
    this.usageLedger.record(usage, numbers).catch((error: unknown) => {
      this.logger.warn(`AI usage not recorded: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}
