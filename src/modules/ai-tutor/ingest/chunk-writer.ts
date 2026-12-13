import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';

import type { PlannedAsset } from './asset-plan';
import type { Chunk, SourceStatus } from './ingest.types';
import type { ReadFacts } from './vision/vision.types';

/** Everything a finished read writes for one asset. */
export interface SourceResult {
  status: SourceStatus;
  statusReason: string | null;
  contentHash: string | null;
  chunks: Chunk[];
  quarantinedBlocks: number;
  /** One vector per chunk, same order, or null for keyword-only. */
  embeddings: number[][] | null;
  embeddingModel: string | null;
  /** Pictures / narration read and still unread (null: the asset has none). */
  readFacts?: ReadFacts | null;
}

/** Rows per INSERT statement. */
const INSERT_BATCH = 100;

/**
 * Writes one asset's chunks and status (v2 docs/ai-tutor/02 §1 step 8).
 *
 * Atomic: the source row is upserted, its old chunks deleted and the new ones
 * inserted in ONE transaction, so a reader sees either the old index or the
 * new one, never a half-written mix. Re-running is idempotent.
 *
 * The `embedding` column exists only where pgvector is installed (0125's DO
 * block). It is looked up once; without it — or without vectors — chunks are
 * written for keyword search only (`embedding_model` NULL).
 *
 * `organization_id` is the content OWNER's org (doc 01 §2), never a learner's.
 */
@Injectable()
export class ChunkWriter {
  private readonly logger = new Logger('TutorChunkWriter');
  private embeddingColumn: Promise<boolean> | null = null;

  constructor(private readonly database: DatabaseService) {}

  /** Does `ai_content_chunks.embedding` exist? Asked once per process. */
  hasEmbeddingColumn(): Promise<boolean> {
    if (!this.embeddingColumn) {
      this.embeddingColumn = this.database.db
        .all<{ n: number }>(sql`
          SELECT count(*) AS n FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'ai_content_chunks' AND column_name = 'embedding'
        `)
        .then((rows) => Number(rows[0]?.n ?? 0) > 0)
        .catch((error: unknown) => {
          this.embeddingColumn = null; // ask again next time
          this.logger.warn(`Could not check for the embedding column: ${String(error)}`);
          return false;
        });
    }
    return this.embeddingColumn;
  }

  /** Replace an asset's chunks and record its status. Returns the source id. */
  async write(asset: PlannedAsset, result: SourceResult): Promise<number> {
    const vectors =
      result.embeddings && result.embeddings.length === result.chunks.length && (await this.hasEmbeddingColumn())
        ? result.embeddings
        : null;
    const model = vectors ? result.embeddingModel : null;
    const suspicious = result.chunks.filter((c) => c.suspicious).length;

    return this.database.db.transaction(async (tx) => {
      const up = await tx.execute(sql`
        INSERT INTO ai_content_sources
          (organization_id, course_id, lesson_id, asset_ref, content_type, source_version, content_hash,
           status, status_reason, chunk_count, quarantined_blocks, suspicious_blocks, read_facts, indexed_at, updated_at)
        VALUES (${asset.organizationId}, ${asset.courseId}, ${asset.lessonId}, ${asset.assetRef}, ${asset.contentType},
                ${asset.sourceVersion}, ${result.contentHash}, ${result.status}, ${result.statusReason},
                ${result.chunks.length}, ${result.quarantinedBlocks}, ${suspicious},
                ${result.readFacts ? JSON.stringify(result.readFacts) : null}::jsonb, now(), now())
        ON CONFLICT (asset_ref) DO UPDATE SET
          organization_id = EXCLUDED.organization_id, course_id = EXCLUDED.course_id,
          lesson_id = EXCLUDED.lesson_id, content_type = EXCLUDED.content_type,
          source_version = EXCLUDED.source_version, content_hash = EXCLUDED.content_hash,
          status = EXCLUDED.status, status_reason = EXCLUDED.status_reason,
          chunk_count = EXCLUDED.chunk_count, quarantined_blocks = EXCLUDED.quarantined_blocks,
          suspicious_blocks = EXCLUDED.suspicious_blocks, read_facts = EXCLUDED.read_facts,
          indexed_at = now(), updated_at = now()
        RETURNING id
      `);
      const sourceId = Number((up.rows[0] as { id: number }).id);
      await tx.execute(sql`DELETE FROM ai_content_chunks WHERE source_id = ${sourceId}`);

      for (let i = 0; i < result.chunks.length; i += INSERT_BATCH) {
        const slice = result.chunks.slice(i, i + INSERT_BATCH);
        const values = slice.map((c, k) => {
          const common = sql`${sourceId}, ${asset.organizationId}, ${asset.courseId}, ${asset.moduleId}, ${asset.lessonId},
            ${asset.assetRef}, ${asset.contentType}, ${JSON.stringify(c.locator)}::jsonb, ${c.heading}, ${c.text},
            ${c.tokenCount}, ${c.suspicious}, ${model}`;
          return vectors ? sql`(${common}, ${`[${vectors[i + k].join(',')}]`}::vector)` : sql`(${common})`;
        });
        await tx.execute(sql`
          INSERT INTO ai_content_chunks
            (source_id, organization_id, course_id, module_id, lesson_id, asset_ref, content_type, locator,
             heading, chunk_text, token_count, suspicious, embedding_model${vectors ? sql`, embedding` : sql``})
          VALUES ${sql.join(values, sql`, `)}
        `);
      }
      return sourceId;
    });
  }
}
