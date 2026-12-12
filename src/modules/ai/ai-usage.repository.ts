import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';

/** Who a model call served, for the cost ledger. Never sent to the model. */
export interface AiUsageContext {
  organizationId: number;
  /** The person the call served; null/omitted for organization-level work. */
  userId?: number | null;
  /** tutor | learner_insights | admin_insights | hr_matching | ... */
  feature: string;
}

/** Token use and cost as OpenRouter reports them in `usage`. */
export interface AiUsageNumbers {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/**
 * The AI cost ledger (0124). ACTIVITY: each row carries the tenant it was
 * spent for. Counts only, never prompt or output text.
 */
@Injectable()
export class AiUsageRepository {
  constructor(private readonly database: DatabaseService) {}

  async record(context: AiUsageContext, usage: AiUsageNumbers): Promise<void> {
    await this.database.db.run(sql`
      INSERT INTO ai_usage_ledger
        (organization_id, user_id, feature, model, input_tokens, output_tokens, cost_usd)
      VALUES (${context.organizationId}, ${context.userId ?? null}, ${context.feature},
              ${usage.model}, ${usage.inputTokens}, ${usage.outputTokens}, ${usage.costUsd})
    `);
  }

  /** Tokens an organization spent on one feature since `since` (ISO time). */
  async tokensSince(organizationId: number, feature: string, since: string): Promise<number> {
    const rows = await this.database.db.all<{ total: string | number | null }>(sql`
      SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total
      FROM ai_usage_ledger
      WHERE organization_id = ${organizationId} AND feature = ${feature}
        AND created_at >= ${since}
    `);
    return Number(rows[0]?.total ?? 0);
  }

  /** US$ an organization spent on one feature since `since` (ISO time). */
  async costSince(organizationId: number, feature: string, since: string): Promise<number> {
    const rows = await this.database.db.all<{ total: string | number | null }>(sql`
      SELECT COALESCE(SUM(cost_usd), 0) AS total
      FROM ai_usage_ledger
      WHERE organization_id = ${organizationId} AND feature = ${feature}
        AND created_at >= ${since}
    `);
    return Number(rows[0]?.total ?? 0);
  }
}

/**
 * Reads OpenRouter's `usage` block. Tolerant: any missing number is 0, so a
 * host that omits cost still records tokens.
 */
export function usageFromResponse(
  json: unknown,
  fallbackModel: string,
): AiUsageNumbers | null {
  const body = json as {
    model?: unknown;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown };
  };
  if (!body || typeof body !== 'object' || !body.usage) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    model: typeof body.model === 'string' && body.model ? body.model : fallbackModel,
    inputTokens: Math.round(n(body.usage.prompt_tokens)),
    outputTokens: Math.round(n(body.usage.completion_tokens)),
    costUsd: n(body.usage.cost),
  };
}
