### 10.86 (v2) AI tutor content index (0125)

Phase 1 ingestion: text first. The tutor reads article bodies, WebVTT captions, PDFs (text layer) and plain
`.txt`/`.csv` files into `ai_content_chunks`; every other asset gets an `ai_content_sources` row with a plain
reason so admins can see what the tutor cannot read yet. Code: `src/modules/ai-tutor/ingest/**`,
`src/modules/ai-tutor/readiness/**`.

#### Modules

- `TutorIngestModule` (light, API + worker): `TutorIngestQueue` (enqueue/remove API), `ChunkWriter`,
  `EmbeddingService`, `TutorIngestRepository`. Imported by Courses, Media, CourseResources and
  Organizations for their hooks. Depends only on the database, config and `AiModule`.
- `TutorIngestWorkerModule`: `TutorIngestService` (reads R2 through MediaModule's client, runs the pipeline,
  nightly reconcile). Imported by `WorkerModule` (consumer) and `AppModule` (e2e calls `process` directly).
- `TutorReadinessModule`: the admin readiness reads.

#### Pipeline (one job = one asset)

plan (asset-plan.ts, from live rows) → read bytes/body (byte caps) → extract (article / captions / pdf / text)
→ answer-key quarantine → injection hygiene → chunk → embed (only when the `embedding` column exists and a
model is configured) → replace the asset's chunks in ONE transaction and set status.

- `asset_ref`: `lesson:<id>:body|captions|document`, `resource:<id>`, `course_resource:<id>` (shared helpers),
  plus `lesson:<id>:video|link|scorm` for unsupported sources (`extraAssetRef` in asset-plan.ts).
- `organization_id` on sources and chunks = the content OWNER org (`lessons.organization_id` /
  `course_resources.organization_id`); chunks carry `course_id`, `module_id`, `lesson_id`.
- `source_version` = `i1|<kind>|<key or md5(body)>|...`; bump `INGEST_VERSION` to re-read everything.
- `content_hash` = sha256 of the bytes / body.
- Never planned: inactive lessons, staged lessons (no module), `quiz` and `session` lessons. No code path reads
  `assessments*`.

Locators: article `{heading_anchor_id, section_title}` (ids from `headingAnchors()`, the function that serves
them) or, with no H1–H3, `{heading_anchor_id: null, section_title: null, paragraph_index}` per ~500-token run;
captions `{start_seconds, end_seconds}` (integers, 45–90 s windows ending on a sentence); PDF
`{page_number, section_heading}` (largest font on the page); txt/csv `{page_number: 1, section_heading: null}`.

Chunking: 350–600 tokens, hard max 900 (incl. overlap), 60-token overlap only within one locator unit, code /
list / table never split (an oversize one is its own chunk; only past 4,000 tokens is it cut by lines), tiny
(<80) pieces merged within the unit. Exactly one locator per chunk. The embedding input is prefixed with
`Course › Module › Lesson › <citation label>`; `chunk_text` stores the text without it.

Quarantine (02 §9): sections/pages headed Answer key / Answers / Solutions / Marking scheme / Rubric /
Instructor (or facilitator/trainer) notes|guide are dropped with their sub-sections until the next heading of the
same or higher rank, and counted in `quarantined_blocks` (pages for PDFs, sections otherwise). Files or resources
whose name/title matches are not read at all (status `empty`, `quarantined_blocks` 1, plain reason).

Injection hygiene (04 §6.2–6.3): zero-width, BOM, soft hyphen and bidi controls removed; chunks with
instruction-like lines ("ignore … instructions", "system prompt", "you are now", "assistant:", "system:",
"disregard") keep their text, get `suspicious = true`, counted in `suspicious_blocks`.

#### Statuses and reasons

`queued` (hook) → `running` → `ready` | `partial` (page/chunk limit, scanned pages) | `empty` (no text, all
quarantined, answer-key file) | `failed` (storage off, file missing, damaged/encrypted PDF, pdfjs missing) |
`skipped_too_large` (over DOCUMENT_MAX_BYTES / CAPTION_MAX_BYTES) | `unsupported` (video without captions,
YouTube/Vimeo/links, SCORM, PowerPoint, Word, spreadsheets, images, fully scanned PDFs). Every non-ready status
carries a plain `status_reason`; `ready` with quarantine says "Left out N pages/sections that look like an answer
key, …".

#### Queue (pg-boss 12)

- `tutor-ingest`: the first on-demand queue. Policy `stately`, `singletonKey = asset_ref` (one queued + one
  active per asset — repeated saves coalesce), `group = owner org id`; worker `localConcurrency 2`,
  `localGroupConcurrency 1`; retryLimit 2 (backoff, 60 s), expire 15 min, delete after 7 days.
- `tutor-ingest-reconcile`: cron `15 2 * * *` UTC. Deletes sources of gone/inactive/staged/quiz/session lessons
  and deleted resources; re-plans every indexable lesson/course file whose gate is open and queues what changed,
  failed, or sat in queued/running over an hour; re-queues sources whose chunks lack vectors from the current
  model (only when the embedding column exists).
- The API sends through its own small pg-boss client (`supervise:false, schedule:false`), started lazily on the
  first send; if pg-boss is unreachable the source stays `queued` with its old version and the reconcile
  re-sends it. The worker attaches its own instance (`attachBoss`). pg-boss and pdfjs-dist are ES modules and
  are loaded with Node's native require (`native-require.ts`, works under Jest too).

Gate: jobs are sent only when `ai.enabled` (+ key) AND (`organizations.ai_tutor_enabled = 1` for the lesson's
org OR the course is owned by the platform org). Deletes always happen, gate or not.

#### Hooks (each one line, never throws)

`courses.service`: insertLesson, updateLesson (incl. deactivate → sync delete), setLessonModule, removeLesson,
createResource, removeResource, removeModule (drops now-staged lessons' sources), duplicate (reads the copy).
`media.service`: confirmVideoUpload, removeVideo, uploadCaptions, removeCaptions. `course-resources.service`:
create, remove. `organizations.service.updateOwnOrganization`: tutor switch 0→1 reads every course the org
owns (background). Unsupported/answer-key-file statuses are written inline (no job).

#### Routes

- `GET /api/admin/lessons/:lessonId/tutor-readiness` (Roles admin, CrossPortal CONTENT_READERS, contentScope,
  id or public id) → `{ lesson_id, sources: [{ asset_ref, content_type, label, status, status_reason,
  chunk_count, quarantined_blocks, suspicious_blocks, indexed_at }], summary }`.
- `GET /api/admin/courses/:courseId/tutor-readiness` → `{ course_id, tutor_enabled, summary, lessons: [{
  lesson_id, title, module_title, content_type, sources, summary }], course_files: { sources, summary } }`.
- Summary e.g. "The tutor can read 12 pages and 3 sections · 2 left out (answer key) · 1 item it can't read yet".
  Other org → 404; learner → 403.

#### Environment

| Variable | Default | Purpose |
|---|---|---|
| `AI_EMBEDDING_MODEL` | `google/gemini-embedding-001` | Embedding model ('TBD'/empty = keyword only) |
| `AI_EMBEDDING_DIMS` | `1536` | Sent as `dimensions`; must equal the `vector(…)` column |
| `TUTOR_MAX_PDF_PAGES` | `300` | Pages read per PDF; beyond → `partial` |
| `TUTOR_MAX_CHUNKS_PER_ASSET` | `2000` | Chunks kept per asset; beyond → `partial` |
| `DOCUMENT_MAX_BYTES` / `CAPTION_MAX_BYTES` | existing | Byte caps for reading files / captions |
| `TUTOR_PDFJS_DIR` | unset | Dev only: a directory whose node_modules has pdfjs-dist, if not installed in the project |

Embeddings: `POST ${AI_BASE_URL}/embeddings` `{model, input[≤64], dimensions, provider: AI_PROVIDER_POLICY,
usage:{include:true}}`; never throws (null on any failure); usage → `ai_usage_ledger` feature `tutor_ingest`,
org = content owner.

#### Running without pgvector (production today) and the later backfill

Without the `vector` extension, 0125's DO block adds no `embedding` column. `ChunkWriter.hasEmbeddingColumn()`
checks `information_schema.columns` once per process; when absent the embedding call is skipped entirely (no
OpenRouter spend, no error), chunks are written with `embedding_model = NULL`, sources reach `ready`, and
retrieval is keyword-only (`tsv`).

To turn semantic search on later: install pgvector on the database, re-run migration 0125 (it is idempotent; the
DO block then creates the extension, `embedding vector(1536)` and the HNSW index), and restart API + worker (the
column check is cached per process). The next nightly reconcile finds every `ready`/`partial` source whose
chunks have `embedding_model IS DISTINCT FROM AI_EMBEDDING_MODEL` and re-queues it; each re-read writes vectors.
To backfill at once instead of waiting, run `TutorIngestService.reconcile()` in the worker (or queue
`tutor-ingest-reconcile` once). Changing the model later triggers the same re-embed; changing the dimension
needs a new migration for the column.

#### Dependency

`pdfjs-dist` 4.10.38 (same as v2, so page numbers match) added to `package.json`; `package-lock.json` NOT
updated — run `npm install` in the server before deploy. Without it PDFs end `failed` ("PDF reading isn't set up
on this server yet."); everything else works. Its optional `@napi-rs/canvas` is not needed (text only).
