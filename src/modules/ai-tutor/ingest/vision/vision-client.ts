/**
 * The one way the tutor's ingestion sends pictures to the vision model —
 * video keyframes and course pictures alike. Each picture follows a short
 * text label ("Frame at 04:15", "Picture 2"); the reply is strict JSON with
 * one item per picture: its label, a kind, the visible text verbatim and a
 * short description.
 *
 * Request settings (v2 docs/ai-tutor/07): `AI_VISION_MODEL`, no temperature,
 * `reasoning: { effort: 'low' }`, strict json_schema; `AiClientService`
 * adds the ZDR provider policy and logs usage in `ai_usage_ledger` under the
 * caller's feature and the content owner's org. One retry. Only the pictures
 * and fixed prompts are sent — never a lesson title, a course name or a person.
 */
import type { AiClientService, AiContentPart, AiJsonSchema } from '@/modules/ai/ai-client.service';
import type { AiUsageContext } from '@/modules/ai/ai-usage.repository';

export interface LabelledImage {
  label: string;
  mime: string;
  bytes: Buffer;
}

export interface ImageBatchOptions {
  system: string;
  /** The json_schema name ('frames' for video, 'pictures' for course pictures). */
  schemaName: string;
  /** The item property that echoes the label ('t' for frames, 'label' for pictures). */
  labelKey: string;
  /** The extra item properties, all strings (e.g. kind, on_screen_text, visual). */
  fields: string[];
  /** The first text part, before the pictures. */
  intro: string;
  model: string;
  usage: AiUsageContext;
  maxTokens?: number;
}

/** The strict schema: `{ <schemaName>: [{ <labelKey>, ...fields }] }`, all strings. */
export function imageBatchSchema(o: Pick<ImageBatchOptions, 'schemaName' | 'labelKey' | 'fields'>): AiJsonSchema {
  const keys = [o.labelKey, ...o.fields];
  return {
    name: o.schemaName,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: [o.schemaName],
      properties: {
        [o.schemaName]: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: keys,
            properties: Object.fromEntries(keys.map((k) => [k, { type: 'string' }])),
          },
        },
      },
    },
  };
}

/**
 * Send labelled pictures in one call (retried once). Returns the reply's
 * items, or null when both attempts failed or the reply had no items.
 */
export async function readImageBatch(
  ai: Pick<AiClientService, 'completeJson'>,
  images: LabelledImage[],
  o: ImageBatchOptions,
): Promise<Array<Record<string, unknown>> | null> {
  if (!images.length) return [];
  const content: AiContentPart[] = [{ type: 'text', text: o.intro }];
  for (const img of images) {
    content.push({ type: 'text', text: img.label });
    content.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.bytes.toString('base64')}` } });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await ai.completeJson<Record<string, unknown>>({
      system: o.system,
      user: content,
      jsonSchema: imageBatchSchema(o),
      model: o.model,
      maxTokens: o.maxTokens ?? 8000,
      temperature: null,
      reasoning: { effort: 'low' },
      timeoutMs: 120_000,
      usage: o.usage,
    });
    const items = reply && Array.isArray(reply[o.schemaName]) ? (reply[o.schemaName] as unknown[]) : null;
    const objects = items?.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') ?? [];
    if (objects.length) return objects;
  }
  return null;
}
