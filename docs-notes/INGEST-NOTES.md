### 10.86 (v2) AI tutor content index (0125)

Phase 1 ingestion: text first. The tutor reads article bodies, WebVTT captions, PDFs (text layer), plain
`.txt`/`.csv` files and SCORM / xAPI / cmi5 packages (see "SCORM packages" below) into `ai_content_chunks`; every other asset gets an `ai_content_sources` row with a plain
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
  plus `lesson:<id>:scorm` (the lesson's package) and `lesson:<id>:video|link` for unsupported sources
  (`extraAssetRef` in asset-plan.ts).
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
YouTube/Vimeo/links, PowerPoint, Word, spreadsheets, images, fully scanned PDFs, SCORM packages with nothing
readable inside). Every non-ready status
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

#### SCORM packages (v2 docs/ai-tutor/08, steps 1–5 and 8)

Code: `src/modules/ai-tutor/ingest/scorm/**`. One source per SCORM lesson (`lesson:<id>:scorm`, content type
`scorm`), read by a job like every other asset. The worker lists the package's prefix in R2
(`tenants/<org>/scorm/<dir>/`, `scorm_packages.storage_prefix`) and reads text files only, through the same
capped reader as documents. **No package code is ever run**: tool data is found by function name and its
string argument is cut out by a strict string-literal scanner (`js-literal.ts`: JS escapes decoded; variables,
expressions and `${…}` templates refused), then `JSON.parse`d or base64-decoded.

1. Manifest (`manifest.ts`, fast-xml-parser, namespace prefixes removed, DOCTYPE stripped): `imsmanifest.xml` →
   default organization → items in order → `identifierref` → resource (+ `xml:base`, + dependency files) →
   `sco_id` = item identifier, `sco_title`, launch href, file list, mastery score (1.2 `masteryscore`, 2004
   `primaryObjective satisfiedByMeasure`); else `cmi5.xml` AUs (inside blocks too); else `tincan.xml`
   activities with a `<launch>` (interaction activities are never read). No usable item → the package row's
   `entry_point`.
2. Tool detection (`detect.ts`, file names + data markers): Storyline (`html5/data/js/data.js` with
   `globalProvideData(`), Rise (`scormcontent/` + `runtime-data.js` `__jsonp` / `und.js` `__resolveJsonp` /
   `courseData = deserialize(`), H5P (`h5p.json`, `content/content.json` or `H5PIntegration =`), Captivate
   (`assets/js/CPM.js`), iSpring (`data/player.js` + `data/slideN.js`), Lectora (`trivantis*.js`), a hosted-course
   launcher (≤ 6 content files, ≤ 300 characters of own text, a remote frame / redirect / `launch_url`-style
   setting), video (an mp4 and ≤ 3 pages), else plain HTML.
3. Readers (`readers/*.ts`):
   - Rise: one lesson = one unit ("Lesson 3: Data privacy"), numbered as the menu shows them (section dividers
     are not lessons); blocks in array order; text fields (heading, title, paragraph, description, caption,
     quote, label …) read as visible HTML text; lists as "- item"; image alt as "[Image: …]".
   - Storyline: one slide = one unit ("Slide 7: Escalation steps"), numbered in `slideMap.slideRefs` order
     (scene order when absent); text = every `altText` / `accText` in the slide file
     (`html5/data/js/<slideId>.js`), de-duplicated; notes when a `notes` / `slideNotes` key exists.
   - H5P: Course Presentation → one unit per slide (title from the slide keyword); Interactive Book → one page
     per chapter; anything else → one page. Read: AdvancedText/Text/Table, Accordion, Dialogcards (front —
     back), Column, Image alt, Link. Unknown libraries are skipped and named in the reason.
   - Plain HTML (`html-visible.ts`, its own tolerant parser): each SCO's launch page, then its other listed
     pages; one page = one unit ("Page 4: Scoring", title = first h1/h2 else `<title>`). Never read:
     `<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`, `<iframe>`, `<object>`, `<head>`, buttons,
     selects, comments, elements hidden by `hidden` / `aria-hidden` / `display:none` / `visibility:hidden`.
     Kept: headings (own block), paragraphs, lists, tables (pipe rows), image alt text. Also the fallback
     for Lectora / video packages and for tool data that cannot be parsed (Captivate is `unsupported`).
4. Quarantine — on the structured data, before any text is flattened; every dropped item counted once in
   `quarantined_blocks` (`scorm-quarantine.ts`). When in doubt, drop.
   - Package: SCOs/AUs whose URL is remote are never fetched; SCOs titled quiz / test / exam / assessment /
     knowledge check / post-test …; in a package of SEVERAL SCOs, SCOs with a mastery score. (A single SCO with
     a mastery score is kept: Storyline and Rise set one on the whole course whenever a quiz is tracked, and
     their readers drop the questions one by one.)
   - Any JSON object holding `correct`, `isCorrect`, `correctAnswer(s)`, `correctResponse(s)`,
     `correctResponse(s)Pattern(s)`, `correct_responses`, `answerKey`, `feedbackCorrect/Incorrect`,
     `chosenFeedback`, `notChosenFeedback`, `tipsAndFeedback`, `matchTitle`, `cmi.interactions`, `interactions`,
     `status: "correct"|"incorrect"`, or score/points next to answers/choices/options.
   - Rise: `knowledgeCheck` blocks and any block holding an answer key (one count per question); quiz lessons
     (one per question); every `feedback` field, even outside a quiz.
   - Storyline: question slides (kind/type question/quiz/survey/interaction, lmsId naming an interaction type
     such as `MultiChoice`, `TrueFalse`, `Matching…`, or an answer key in the slide data or its slide file);
     results slides and slides titled like a quiz (quiz parts).
   - H5P: MultiChoice, SingleChoiceSet, TrueFalse, Blanks, DragText, DragQuestion, MarkTheWords, QuestionSet,
     Summary, Essay, ArithmeticQuiz, Flashcards, Crossword, InteractiveVideo … (answers can sit inside the
     text) and any params with an answer key; containers (Column, Accordion) are checked one level at a time
     so a question inside a chapter drops the question, not the chapter.
   - HTML: `<form>`s; the nearest container (div/section/fieldset/table/article) around radio/checkbox/text
     inputs, selects and textareas (never the whole page); elements with `data-correct*`; elements whose
     class or id says quiz/question/assessment/answer/feedback; pages named question*, quiz*, assessment*,
     test*, exam*, answer*. Scripts such as `questions.js` are never opened.
5. Locator `{ package_id, sco_id, sco_title, unit_kind (slide|page|lesson|block|au), unit_index (1-based,
   player numbering — quiz slides keep their numbers), unit_title, tool, tool_ref }` (`ScormLocator` in
   `src/common/tutor-content.ts`). Citation label "Slide 7: Escalation steps", "Page 4: Scoring",
   "Lesson 3: Data privacy" ("Part 2" for an AU). The citation does not jump: the package cannot be opened
   at a slide yet, so v2 opens the package and says "Go to slide 7 in the course window" from
   `locator_json.unit_kind/unit_index/unit_title`. Nothing writes `lesson_location` / `suspend_data`. The
   tutor's status names the source "Course package"; readiness labels it "SCORM package" and counts slides /
   lessons / pages ("The tutor can read 24 slides · 10 left out (quiz)").
6. Status + reason (`scorm.extractor.ts` → the service): first sentence "Read 24 of 31 slides (Storyline).",
   then what made it partial, then "Left out 10 quiz questions [and 2 other quiz parts (quiz pages, forms or
   results slides)]."
   - `ready`: a known reader (or a hand-built HTML package) and every unit gave text.
   - `partial`: some units have no text ("6 slides have no text the tutor can read (pictures, video or
     narration only)."), a tool without a reader ("There is no Captivate reader yet, so only the text on the
     package's web pages was read."), tool data that could not be parsed, remote AUs beside local ones, a
     listed page missing, a file over its cap, the package limit, or the chunk limit.
   - `unsupported`: content only on another site (cmi5 remote AUs, a hosted launcher such as Elucidat
     "SCORM for LMS"), or no readable text anywhere (reason names the tool when known).
   - `empty`: everything found was quiz ("Everything the tutor found in this package is quiz questions, so it
     was left out.").
   - `failed`: storage not configured, or no files under the package's prefix.
   - A lesson without a package, or a package uploaded before R2 (no `storage_prefix`), is `unsupported`
     without a job.
7. Limits (`PACKAGE_LIMITS`): 2,000 files and 200 MiB read per package (doc 02 §10); a page/manifest ≤ 5 MiB,
   a tool data file ≤ 64 MiB; media is listed, never downloaded. Over a limit → read up to it, `partial`.
8. Versioning, hooks, cache: `source_version` = `i1|scorm|<package id>|<storage prefix>|<SCORM_READER_VERSION>`
   (bump `SCORM_READER_VERSION` in `scorm/scorm.types.ts` to re-read every package). Packages are never
   changed in place (a re-upload is a new package row), so the existing lesson create/update hooks cover
   attach and replace; duplicate → `enqueueCourse`; the nightly reconcile re-plans SCORM lessons like any
   other. Reads are cached in `ai_asset_cache` (`content_hash = 'scorm:' || storage_prefix`, extractor
   `scorm-reader@<version>`, model `static`), so lessons sharing a package (duplicated courses) read it once;
   the reconcile deletes cached reads of deleted packages and of older reader versions. `content_hash` on the
   source = sha256 over every file read (path + bytes).

Checked against real packages (reader `s2`, 2026-12-12). 22 free public packages (Rustici golf 1.2/2004,
Tin Can golf, ADL CATAPULT cmi5, three Rise courses, three Storyline 3.13–3.73 courses, four H5P, iSpring
Player SDK sample, two Captivate 11.x, one Lectora) were read by a local harness; no package content is
committed — fixtures are synthetic copies of the shapes. What the real files showed:
- Storyline: message/prompt scenes are `isMessageScene: true` with no slide file (skipped, not "missing").
  A question slide carries `interactions: [{kind:'interaction', lmsId:'MultiChoice', choices:[{lmstext}]}]`
  on its `data.js` entry (the slide's own lmsId is just `SlideN`). Question banks are `slideBank.slides`,
  drawn by a scene's `slidedraws` (counted as questions). Results slides are found by the actions
  `setquizcomplete` / `resetquiz` / `setdrawreview` in the slide file. Text is `altText` in `data.vectorData`;
  default shape names, file names, `%var%` / `^%^` references and "Page 2 of 13" are junk and dropped. No
  notes or caption keys were present in any sample. Only titles that are just a quiz word ("Final quiz",
  "Lesson 6: Quiz") drop a slide; "Phases of the assessment" is content.
- Rise: data is `__resolveJsonp("course:und","<base64>")` in `locales/und.js` — in `scormcontent/` (SCORM
  export) or at the root next to `lib/rise/` (web export; detected as Rise before Storyline). Quiz lessons are
  `type: 'quiz'`. Scenario blocks keep choices in `slides[].responses[]` (dropped; only slide titles and
  descriptions are read). Sorting blocks (`piles`, `items[].pileId`) are questions. A Storyline block is
  `family: '360'` with `items[].media.storyline.src = "<id>/story.html"`; its published course in
  `assets/<id>/` is read with the Storyline reader.
- H5P: also question libraries AdvancedBlanks, Dictation, ImageChoice, ImageSlider question, Memory,
  PersonalityQuiz, BranchingQuestion, DragNDrop, ImageMultipleHotspotQuestion; ImageHotspots and Agamotto are
  read as containers; H5P.Nil is silent.
- iSpring (`readers/ispring.reader.ts`): the launch page holds `var presInfo = "<base64 zlib JSON>"`
  (inflated with a size cap); `s[]` = slides, `t` title, `x` text lines. Slides with an answer key or a
  quiz-only title are dropped.
- Captivate 11.x: `CPM.js` is a JS object literal (not JSON) with mostly empty `accstr`; `project.txt` has no
  slide text. No reader: status is `unsupported` with a Captivate reason (the old fallback read only
  `goodbye.html`).
- Lectora: text boxes are `textN.addInnerText('…')` calls (read through the literal scanner, aria-hidden
  copies removed). Pages with `ObjInline('qu…' | 'combo…' …)`, `new ObjQuestion`/`ObjTest` or trivantis test
  scripts are quiz pages (one count per question id).
- Plain HTML: wrapper pages (`scormdriver/`, `lms/`, goodbye / blank / aicccomm pages) are never units. A page
  with 2 or more titled `<script type="text/template">` screens (CATAPULT cmi5) gives one unit per screen;
  quiz screens are dropped. When a single SCO lists no files (Tin Can golf) the package's other pages are
  read as its units. The video rule now also needs ≤ 600 characters of visible text.

Not done yet (doc 08 build order 5–10): narration / audio transcription; captions inside video packages;
sandboxed rendering + vision OCR for image-only slides; Captivate (classic and 12+), dominKnow, Gomo, Elucidat
readers; deep links into a slide or SCO (needs every SCO's href stored and a player that can launch one); Rise
block-level sub-labels ("› Accordion: Lawful bases"). Still unverified: Storyline notes/caption keys (none in
the samples), iSpring quiz/notes keys and current iSpring Suite output, Lectora question types beyond
`ObjInline`, Rise audio captions, H5P SCORM exports with inline `H5PIntegration`.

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
