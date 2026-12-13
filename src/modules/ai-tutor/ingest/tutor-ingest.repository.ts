import { Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { idList } from '@/database/id-list';

import type { LessonPlanRow, PlannedAsset, ResourcePlanRow } from './asset-plan';

/** A lesson's plan row plus what the enqueue gate and the embedding header need. */
export interface LessonPlanContext extends LessonPlanRow {
  courseName: string;
  moduleTitle: string | null;
  /** The org switched the tutor on, or the course is platform (shared) content. */
  gateOpen: boolean;
}

export interface StoredSource {
  assetRef: string;
  lessonId: number | null;
  sourceVersion: string;
  status: string;
  updatedAt: string;
}

const textList = (values: string[]): SQL => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;

/** Lessons that may never be indexed: inactive, staged, quiz or session. */
const INELIGIBLE = sql`(l.is_active <> 1 OR l.module_id IS NULL OR l.content_type IN ('quiz', 'session'))`;

/**
 * Reads and deletes for the AI tutor's content index (0125). CONTENT tables:
 * every source/chunk row carries the content OWNER's org. Called only by the
 * ingest queue and the worker — never with request input other than ids that
 * the calling service has already resolved within the admin's scope.
 *
 * Never reads `assessments*` tables (doc 02 §9): there is no code path here
 * that could index an answer key.
 */
@Injectable()
export class TutorIngestRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  async lessonPlanRows(lessonIds: number[]): Promise<LessonPlanContext[]> {
    if (!lessonIds.length) return [];
    const rows = await this.db.all<Record<string, unknown>>(sql`
      SELECT l.id, l.organization_id, l.course_id, l.module_id, l.title, l.content_type,
             l.content_url, l.video_key, l.caption_key, l.document_key, l.document_name,
             l.document_mime, md5(NULLIF(l.body_html, '')) AS body_md5, l.is_active,
             l.scorm_package_id, sp.storage_prefix AS scorm_storage_prefix, sp.title AS scorm_title,
             sp.entry_point AS scorm_entry_point, c.name AS course_name, cm.title AS module_title,
             (o.ai_tutor_enabled = 1 OR co.is_platform) AS gate_open
      FROM lessons l
      JOIN courses c ON c.id = l.course_id
      JOIN organizations o ON o.id = l.organization_id
      JOIN organizations co ON co.id = c.organization_id
      LEFT JOIN course_modules cm ON cm.id = l.module_id
      LEFT JOIN scorm_packages sp ON sp.id = l.scorm_package_id
      WHERE l.id IN ${idList(lessonIds)}
    `);
    return rows.map((r) => ({
      id: Number(r.id),
      organizationId: Number(r.organization_id),
      courseId: Number(r.course_id),
      moduleId: r.module_id === null ? null : Number(r.module_id),
      title: String(r.title),
      contentType: String(r.content_type),
      contentUrl: (r.content_url as string | null) ?? null,
      videoKey: (r.video_key as string | null) ?? null,
      captionKey: (r.caption_key as string | null) ?? null,
      documentKey: (r.document_key as string | null) ?? null,
      documentName: (r.document_name as string | null) ?? null,
      documentMime: (r.document_mime as string | null) ?? null,
      bodyMd5: (r.body_md5 as string | null) ?? null,
      isActive: Number(r.is_active),
      scormPackageId: r.scorm_package_id === null ? null : Number(r.scorm_package_id),
      scormStoragePrefix: (r.scorm_storage_prefix as string | null) ?? null,
      scormTitle: (r.scorm_title as string | null) ?? null,
      scormEntryPoint: (r.scorm_entry_point as string | null) ?? null,
      courseName: String(r.course_name),
      moduleTitle: (r.module_title as string | null) ?? null,
      gateOpen: r.gate_open === true,
    }));
  }

  private mapResource(r: Record<string, unknown>): ResourcePlanRow {
    return {
      id: Number(r.id),
      lessonId: r.lesson_id === null || r.lesson_id === undefined ? null : Number(r.lesson_id),
      courseId: Number(r.course_id),
      organizationId: Number(r.organization_id),
      title: String(r.title),
      source: String(r.source),
      fileKey: (r.file_key as string | null) ?? null,
      fileName: (r.file_name as string | null) ?? null,
      mimeType: (r.mime_type as string | null) ?? null,
      url: (r.url as string | null) ?? null,
    };
  }

  async lessonResources(lessonIds: number[]): Promise<ResourcePlanRow[]> {
    if (!lessonIds.length) return [];
    const rows = await this.db.all<Record<string, unknown>>(sql`
      SELECT r.id, r.lesson_id, l.course_id, r.organization_id, r.title, r.source,
             r.file_key, r.file_name, r.mime_type, r.url
      FROM lesson_resources r JOIN lessons l ON l.id = r.lesson_id
      WHERE r.lesson_id IN ${idList(lessonIds)}
      ORDER BY r.id
    `);
    return rows.map((r) => this.mapResource(r));
  }

  async lessonIdOfResource(resourceId: number): Promise<number | null> {
    const rows = await this.db.all<{ lesson_id: number }>(sql`SELECT lesson_id FROM lesson_resources WHERE id = ${resourceId}`);
    return rows[0] ? Number(rows[0].lesson_id) : null;
  }

  /** A course-wide file with the gate and names for its course. */
  async courseResource(resourceId: number): Promise<(ResourcePlanRow & { courseName: string; gateOpen: boolean }) | null> {
    const rows = await this.db.all<Record<string, unknown>>(sql`
      SELECT r.id, NULL::int AS lesson_id, r.course_id, r.organization_id, r.title, r.source,
             r.file_key, r.file_name, r.mime_type, r.url, c.name AS course_name,
             (o.ai_tutor_enabled = 1 OR co.is_platform) AS gate_open
      FROM course_resources r
      JOIN courses c ON c.id = r.course_id
      JOIN organizations o ON o.id = r.organization_id
      JOIN organizations co ON co.id = c.organization_id
      WHERE r.id = ${resourceId}
    `);
    const r = rows[0];
    if (!r) return null;
    return { ...this.mapResource(r), courseName: String(r.course_name), gateOpen: r.gate_open === true };
  }

  async courseResourceIds(courseIds: number[]): Promise<number[]> {
    if (!courseIds.length) return [];
    const rows = await this.db.all<{ id: number }>(sql`SELECT id FROM course_resources WHERE course_id IN ${idList(courseIds)} ORDER BY id`);
    return rows.map((r) => Number(r.id));
  }

  async lessonIdsOfCourse(courseId: number): Promise<number[]> {
    const rows = await this.db.all<{ id: number }>(sql`SELECT id FROM lessons WHERE course_id = ${courseId} ORDER BY id`);
    return rows.map((r) => Number(r.id));
  }

  /** Courses OWNED by an organization (platform courses are indexed once, under the platform). */
  async courseIdsOwnedBy(organizationId: number): Promise<number[]> {
    const rows = await this.db.all<{ id: number }>(sql`SELECT id FROM courses WHERE organization_id = ${organizationId} ORDER BY id`);
    return rows.map((r) => Number(r.id));
  }

  /** A page of indexable lessons whose gate is open, for the nightly reconcile. */
  async gatedLessonIds(afterId: number, limit: number): Promise<number[]> {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT l.id FROM lessons l
      JOIN courses c ON c.id = l.course_id
      JOIN organizations o ON o.id = l.organization_id
      JOIN organizations co ON co.id = c.organization_id
      WHERE l.id > ${afterId} AND NOT ${INELIGIBLE}
        AND (o.ai_tutor_enabled = 1 OR co.is_platform)
      ORDER BY l.id LIMIT ${limit}
    `);
    return rows.map((r) => Number(r.id));
  }

  async gatedCourseIdsWithResources(): Promise<number[]> {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT DISTINCT c.id FROM course_resources r
      JOIN courses c ON c.id = r.course_id
      JOIN organizations o ON o.id = r.organization_id
      JOIN organizations co ON co.id = c.organization_id
      WHERE o.ai_tutor_enabled = 1 OR co.is_platform
      ORDER BY c.id
    `);
    return rows.map((r) => Number(r.id));
  }

  async storedSourcesOfLessons(lessonIds: number[]): Promise<StoredSource[]> {
    if (!lessonIds.length) return [];
    return this.mapStored(await this.db.all(sql`
      SELECT asset_ref, lesson_id, source_version, status, updated_at
      FROM ai_content_sources WHERE lesson_id IN ${idList(lessonIds)}
    `));
  }

  async storedSourcesByRefs(refs: string[]): Promise<StoredSource[]> {
    if (!refs.length) return [];
    return this.mapStored(await this.db.all(sql`
      SELECT asset_ref, lesson_id, source_version, status, updated_at
      FROM ai_content_sources WHERE asset_ref IN ${textList(refs)}
    `));
  }

  private mapStored(rows: Record<string, unknown>[]): StoredSource[] {
    return rows.map((r) => ({
      assetRef: String(r.asset_ref),
      lessonId: r.lesson_id === null ? null : Number(r.lesson_id),
      sourceVersion: String(r.source_version),
      status: String(r.status),
      updatedAt: String(r.updated_at),
    }));
  }

  /** Sources (and, by cascade, their chunks) removed — nothing stale stays searchable. */
  async deleteSourcesByRefs(refs: string[]): Promise<number> {
    if (!refs.length) return 0;
    const rows = await this.db.all(sql`DELETE FROM ai_content_sources WHERE asset_ref IN ${textList(refs)} RETURNING id`);
    return rows.length;
  }

  async deleteSourcesOfLesson(lessonId: number): Promise<number> {
    const rows = await this.db.all(sql`DELETE FROM ai_content_sources WHERE lesson_id = ${lessonId} RETURNING id`);
    return rows.length;
  }

  /** Sources of lessons that are inactive, staged, quiz or session (optionally in one course). */
  async deleteIneligibleLessonSources(courseId?: number): Promise<number> {
    const rows = await this.db.all(sql`
      DELETE FROM ai_content_sources s USING lessons l
      WHERE s.lesson_id = l.id AND ${INELIGIBLE}
        ${courseId === undefined ? sql`` : sql`AND l.course_id = ${courseId}`}
      RETURNING s.id
    `);
    return rows.length;
  }

  /** Sources whose resource row is gone (resources have no FK to the index). */
  async deleteOrphanResourceSources(): Promise<number> {
    const rows = await this.db.all(sql`
      DELETE FROM ai_content_sources s
      WHERE (s.asset_ref LIKE 'resource:%'
             AND NOT EXISTS (SELECT 1 FROM lesson_resources r WHERE 'resource:' || r.id = s.asset_ref))
         OR (s.asset_ref LIKE 'course_resource:%'
             AND NOT EXISTS (SELECT 1 FROM course_resources r WHERE 'course_resource:' || r.id = s.asset_ref))
      RETURNING s.id
    `);
    return rows.length;
  }

  /**
   * Mark an asset queued (creating its row). The stored version is left alone
   * so a job that never runs is still seen as out of date by the reconcile;
   * existing chunks stay searchable until the new ones replace them.
   */
  async markQueued(a: PlannedAsset): Promise<void> {
    await this.db.run(sql`
      INSERT INTO ai_content_sources (organization_id, course_id, lesson_id, asset_ref, content_type, source_version, status)
      VALUES (${a.organizationId}, ${a.courseId}, ${a.lessonId}, ${a.assetRef}, ${a.contentType}, '', 'queued')
      ON CONFLICT (asset_ref) DO UPDATE SET
        organization_id = EXCLUDED.organization_id, course_id = EXCLUDED.course_id,
        lesson_id = EXCLUDED.lesson_id, content_type = EXCLUDED.content_type,
        status = 'queued', updated_at = now()
    `);
  }

  async markRunning(assetRefValue: string): Promise<void> {
    await this.db.run(sql`UPDATE ai_content_sources SET status = 'running', updated_at = now() WHERE asset_ref = ${assetRefValue}`);
  }

  async lessonBody(lessonId: number): Promise<string | null> {
    const rows = await this.db.all<{ body_html: string | null }>(sql`SELECT body_html FROM lessons WHERE id = ${lessonId}`);
    return rows[0]?.body_html ?? null;
  }

  /**
   * A cached package read (ai_asset_cache). SCORM packages are never changed in
   * place, so the key is the package's storage prefix: a duplicated course
   * (which shares its original's package row) reuses the first read.
   */
  async cachedOutput(contentHash: string, extractor: string): Promise<unknown> {
    const rows = await this.db.all<{ output: unknown }>(sql`
      SELECT output FROM ai_asset_cache WHERE content_hash = ${contentHash} AND extractor = ${extractor} AND model = 'static'
    `);
    return rows[0]?.output ?? null;
  }

  async storeOutput(contentHash: string, extractor: string, output: unknown): Promise<void> {
    await this.db.run(sql`
      INSERT INTO ai_asset_cache (content_hash, extractor, model, output)
      VALUES (${contentHash}, ${extractor}, 'static', ${JSON.stringify(output)}::jsonb)
      ON CONFLICT (content_hash, extractor, model) DO UPDATE SET output = EXCLUDED.output, created_at = now()
    `);
  }

  /** Insert a cache row only if there is none yet; true when this call wrote it. */
  async storeOutputIfAbsent(contentHash: string, extractor: string, output: unknown): Promise<boolean> {
    const rows = await this.db.all(sql`
      INSERT INTO ai_asset_cache (content_hash, extractor, model, output)
      VALUES (${contentHash}, ${extractor}, 'static', ${JSON.stringify(output)}::jsonb)
      ON CONFLICT (content_hash, extractor, model) DO NOTHING
      RETURNING content_hash
    `);
    return rows.length > 0;
  }

  /** Cache rows of one key whose extractor matches a LIKE pattern. */
  async cachedOutputsLike(contentHash: string, pattern: string): Promise<Array<{ extractor: string; output: unknown }>> {
    return this.db.all<{ extractor: string; output: unknown }>(sql`
      SELECT extractor, output FROM ai_asset_cache
      WHERE content_hash = ${contentHash} AND extractor LIKE ${pattern} AND model = 'static'
    `);
  }

  async countCachedLike(contentHash: string, patterns: string[]): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM ai_asset_cache
      WHERE content_hash = ${contentHash} AND model = 'static'
        AND (${sql.join(patterns.map((p) => sql`extractor LIKE ${p}`), sql` OR `)})
    `);
    return Number(rows[0]?.n ?? 0);
  }

  async deleteCached(contentHash: string, extractors: string[]): Promise<void> {
    if (!extractors.length) return;
    await this.db.run(sql`DELETE FROM ai_asset_cache WHERE content_hash = ${contentHash} AND extractor IN ${textList(extractors)}`);
  }

  async deleteCachedLike(contentHash: string, patterns: string[]): Promise<void> {
    await this.db.run(sql`
      DELETE FROM ai_asset_cache WHERE content_hash = ${contentHash}
        AND (${sql.join(patterns.map((p) => sql`extractor LIKE ${p}`), sql` OR `)})
    `);
  }

  /** Every row of one extractor (video plans, for the reconcile). */
  async cachedByExtractor(extractor: string): Promise<Array<{ contentHash: string; output: unknown }>> {
    const rows = await this.db.all<{ content_hash: string; output: unknown }>(sql`
      SELECT content_hash, output FROM ai_asset_cache WHERE extractor = ${extractor} AND model = 'static' ORDER BY created_at
    `);
    return rows.map((r) => ({ contentHash: r.content_hash, output: r.output }));
  }

  /**
   * Finished video reads no source points at any more (a source's
   * content_hash is the sha256 of the read's cache key), kept 30 days so a
   * re-attached video is not paid for twice.
   */
  async deleteUnusedVideoReads(extractor: string): Promise<number> {
    const rows = await this.db.all(sql`
      DELETE FROM ai_asset_cache c
      WHERE c.extractor LIKE 'video-read@%'
        AND (c.extractor <> ${extractor}
             OR (c.created_at < now() - interval '30 days'
                 AND NOT EXISTS (SELECT 1 FROM ai_content_sources s
                                 WHERE s.content_hash = encode(sha256(convert_to(c.content_hash, 'UTF8')), 'hex'))))
      RETURNING c.content_hash
    `);
    return rows.length;
  }

  /**
   * A source whose read is under way elsewhere (a video being prepared):
   * 'running' with a plain reason, and the content hash the finished read
   * will be found by.
   */
  async markWaiting(assetRefValue: string, contentHash: string, reason: string): Promise<void> {
    await this.db.run(sql`
      UPDATE ai_content_sources SET status = 'running', status_reason = ${reason}, content_hash = ${contentHash}, updated_at = now()
      WHERE asset_ref = ${assetRefValue}
    `);
  }

  /** A read in progress says how far it got (status stays 'running'). */
  async markProgress(assetRefValue: string, reason: string): Promise<void> {
    await this.db.run(sql`
      UPDATE ai_content_sources SET status = 'running', status_reason = ${reason}, updated_at = now() WHERE asset_ref = ${assetRefValue}
    `);
  }

  /**
   * Sources whose pictures / narration should be read again: held by the
   * monthly allowance, failed at the model, or (once switched on) switched off.
   */
  async sourceRefsToRetry(kinds: Array<'off' | 'budget' | 'failed' | 'video_off'>): Promise<string[]> {
    if (!kinds.length) return [];
    const rows = await this.db.all<{ asset_ref: string }>(sql`
      SELECT asset_ref FROM ai_content_sources
      WHERE read_facts->>'retry' IN ${textList(kinds)} AND status NOT IN ('queued', 'running')
      ORDER BY id
    `);
    return rows.map((r) => r.asset_ref);
  }

  /** Sources reading (or last read) the bytes with this content hash. */
  async sourceRefsByHash(contentHash: string): Promise<string[]> {
    const rows = await this.db.all<{ asset_ref: string }>(sql`
      SELECT asset_ref FROM ai_content_sources WHERE content_hash = ${contentHash} ORDER BY id
    `);
    return rows.map((r) => r.asset_ref);
  }

  /** Sources held back by a monthly budget: their reason starts with `prefix`. */
  async sourceRefsWithReason(status: string, prefix: string): Promise<string[]> {
    const rows = await this.db.all<{ asset_ref: string }>(sql`
      SELECT asset_ref FROM ai_content_sources WHERE status = ${status} AND status_reason LIKE ${`${prefix}%`} ORDER BY id
    `);
    return rows.map((r) => r.asset_ref);
  }

  /** Cached package reads of packages since deleted, or from an older reader. */
  async deleteStaleScormCache(currentExtractors: string[]): Promise<number> {
    const rows = await this.db.all(sql`
      DELETE FROM ai_asset_cache c
      WHERE c.extractor LIKE 'scorm-reader@%'
        AND (c.extractor NOT IN ${textList(currentExtractors)}
             OR NOT EXISTS (SELECT 1 FROM scorm_packages p WHERE 'scorm:' || p.storage_prefix = c.content_hash))
      RETURNING c.content_hash
    `);
    return rows.length;
  }

  /**
   * Ready sources with chunks lacking an embedding from `model` — for the
   * reconcile once semantic search is available (or the model changed).
   */
  async sourcesMissingEmbeddings(model: string, limit: number): Promise<string[]> {
    const rows = await this.db.all<{ asset_ref: string }>(sql`
      SELECT s.asset_ref FROM ai_content_sources s
      WHERE s.status IN ('ready', 'partial')
        AND EXISTS (SELECT 1 FROM ai_content_chunks c
                    WHERE c.source_id = s.id AND c.embedding_model IS DISTINCT FROM ${model})
      ORDER BY s.id LIMIT ${limit}
    `);
    return rows.map((r) => r.asset_ref);
  }
}
