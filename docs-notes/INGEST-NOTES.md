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
`skipped_too_large` (over DOCUMENT_MAX_BYTES / CAPTION_MAX_BYTES) | `unsupported` (
YouTube/Vimeo/links, a caption-free video over the org's monthly video allowance, PowerPoint, Word, spreadsheets, images and fully scanned PDFs (only while `TUTOR_VISION_ENABLED` is off), SCORM packages with nothing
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
   setting), video (an mp4 and ≤ 3 pages), else plain HTML. Videos are read since reader `s4` (see "Videos
   inside packages").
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

Not done yet (doc 08 build order 5–10): sandboxed rendering of slides drawn
by package code (static picture files and narration are read since reader `s3`, see "Pictures, scans and
narration"; classic Captivate has a reader); Captivate 12+, dominKnow, Gomo, Elucidat
readers; deep links into a slide or SCO (needs every SCO's href stored and a player that can launch one); Rise
block-level sub-labels ("› Accordion: Lawful bases"). Still unverified: Storyline notes/caption keys (none in
the samples), iSpring quiz/notes keys and current iSpring Suite output, Lectora question types beyond
`ObjInline`, Rise audio captions, H5P SCORM exports with inline `H5PIntegration`.

#### Videos without captions (speech + screen)

Code: `src/modules/ai-tutor/ingest/video/**`. Design and measurements: the video research report (2026-12-12,
scripts in the session scratchpad `video-research/bin/`). Captions still win: a lesson with a caption file is
read from it (cheaper, exact); this path runs only for `lesson:<id>:video` (a stored `video_key`, no
`caption_key`) and for lesson/course files whose MIME or extension is video/audio (`resource:<id>`, content
type `video`/`audio`). `source_version` = `i1|video|<key>|<VIDEO_READER_VERSION>` (files: `…|v1` appended).
YouTube/Vimeo/other links stay `unsupported`: "…Upload the video file to this lesson instead and the tutor will
read its speech and screen."

Flow (all pg-boss, policy `stately`, singletonKey = the video's cache key [+ `#part`], group = owner org):

| Job | Does | Expiry / retries | Worker concurrency |
|---|---|---|---|
| `tutor-ingest` (existing) | cached read → chunks now; else start a plan, send prepare, source `running` "Reading the video's speech and screen (no captions needed)…" | 15 min / 2 | 2 |
| `tutor-video-prepare` | probe (`ffmpeg -i`), budget check, ONE ffmpeg pass from a presigned GET (3 h TTL, `-reconnect 1 -reconnect_on_network_error 1 -reconnect_delay_max 30 -rw_timeout 30000000`, `-threads 2`, `-t` max): whole sound track mono 16 kHz MP3 48 kbps + 1 fps 160×90 grey frames on a pipe (keyframe rule) + 1 fps 1280 px JPEGs (non-keyframes deleted as it goes); MP3 cut locally into 600 s parts + 15 s overlap (`-c copy`); parts and keyframes put under R2 `ai-video/<sha>/`; sends the jobs below | 45 min / 2 (3rd failure → `failed` "couldn't open this video file") | 1 |
| `tutor-video-transcribe` | one part → OpenRouter `/audio/transcriptions` (`elevenlabs/scribe-v2`, verbose_json, word+segment, no language/temperature); a reply that fails the checks is retried once, then `qwen/qwen3-asr-1.7b` with `provider.only:["deepinfra"], allow_fallbacks:false`; 90 s timeout per call | 5 min / 3 | 2 |
| `tutor-video-frames` | ≤ 8 keyframes, each after a "Frame at MM:SS" text part, to `AI_VISION_MODEL` (`google/gemini-3.8-flash`), `reasoning:{effort:"low"}`, no temperature, strict json_schema `frames:[{t,kind,on_screen_text,visual}]`, max_tokens 8000; one retry | 5 min / 3 | 2 |
| `tutor-video-assemble` | sent by whichever part/batch finishes last: stitch, sentences, cache the read, drop the working rows and R2 files; every source with that content hash is re-read from the cache in the same job | 15 min / 2 | 1 |

Every request carries `AI_PROVIDER_POLICY` (`zdr`, `data_collection:'deny'`, `require_parameters`), spread
last so a pin cannot loosen it. Only audio bytes, frame images and fixed prompts are sent — no lesson/course
name, no person; the frame prompt also says not to name people. The presigned URL is never logged (ffmpeg's
stderr is masked) nor stored.

- **Transcript checks** (hosts answered HTTP 200 with bad replies in research): words present whenever text is;
  word count within 10 % of the text's; ≤ 250 words in any 60 s; last word ≤ part length + 1 s. Sound events
  (`audio_event`, `[outro jingle]`) dropped. Punctuation is mapped from `text` onto the words in order
  (Scribe returns one segment per file, so segments are never used). Stitching: a word belongs to the part in
  which its midpoint lies before the seam (middle of the overlap); next to a missing part nothing is cut.
  Sentences end at `. ! ? … ।`, a 2.5 s pause, 30 s or 80 words. No speech = < 10 words or < 3 words/min.
- **Keyframes**: mean absolute grey difference from the last kept frame > 0.3, still (≤ 0.5 vs the previous
  second), ≥ 3 s since the last; during motion one forced every 30 s; first frame kept; cap 240/hour (min 8),
  evenly spread; the selector thins itself at 2× the cap to bound disk use. A slide change is kept at the first
  still second after it (t+1).
- **Chunks**: speech windows from the captions reader's `windows()` (45–90 s, sentence end), locator exactly
  `{start_seconds, end_seconds}`; keyframes inside their window in time order as `[On screen at MM:SS · kind]`
  + verbatim lines and `[Picture at MM:SS]` + description; lines unchanged since the previous keyframe are not
  repeated; frames ≥ 10 s from any speech window form screen-only windows (≤ 90 s). code/terminal screens are
  atomic blocks (own chunk when large). Screen text: invisible characters stripped; a frame whose first two
  lines are an answer-key heading (`isQuarantineHeading`) is left out and counted ("Left out N screens…");
  instruction-like text flags the chunk `suspicious` (chunker). Tutor prompt (`tutor-2026-12-12.3`): quote
  screen text as "on screen at MM:SS" from the marker; never write a time not given.
- **Statuses**: `ready` "Read from the video's speech and screen (no captions needed)." (or "…speech…", audio:
  "Read from the recording's speech…"); `partial` "This video has no sound track. The tutor read the on-screen
  text from N screens." / "Only music or other sound, no speech…" / "Read the first 3 hours." / "N of M parts
  of the sound track couldn't be read; they are tried again tonight." / "Some screens couldn't be read…";
  `empty` "There is no speech and no on-screen text in this video…"; `failed` (storage off, file missing,
  ffmpeg missing "Video reading isn't set up on this server yet.", can't open); `unsupported` over the monthly
  allowance ("Your organization's monthly allowance for reading videos (US$25) is used up…") or switched off.
  Readiness: label "Video (speech and screen)", counted as "N minutes of video"; learner status label "Video".
- **Cache and charging**: `ai_asset_cache` rows (model `static`) keyed by `video:<owner org>:md5:<ETag>:<size>`
  when the R2 ETag has no "-" (single-part PUT: the bytes' MD5), else `video:<org>:key:<object key>:<etag>:<size>`
  (ffmpeg reads the URL itself, so no SHA-256 is computed in-process; lesson files are never changed in place).
  Extractors `video-plan@v1`, `video-part@v1#i`, `video-frames@v1#b`, `video-read@v1`. The source's
  `content_hash` = sha256(cache key), which is how assemble finds waiting sources. Same bytes in the same org
  (duplicated course, re-upload) → read once, charged once. Every call is logged in `ai_usage_ledger` feature
  `tutor_ingest_video`, org = content owner. Budget: before starting (spent this UTC month ≥ cap) and after
  the probe (spent + hours × US$0.55 > cap) → `unsupported`; the nightly reconcile re-queues those sources.
- **Reconcile** (nightly, inside `tutor-ingest-reconcile`): a prepare lost > 3 h is re-sent (3 tries); missing
  parts/batches re-sent, or assemble when all are stored; parts that failed are retried on up to 3 nights, then
  the partial read stands; failed/over-budget plans dropped after 20 h; finished reads no source uses dropped
  after 30 days (and older reader versions at once).
- **ffmpeg**: `FFMPEG_PATH` (default `ffmpeg`). The Docker runtime stage copies one pinned static binary from
  `mwader/static-ffmpeg:7.1.1` to `/usr/local/bin/ffmpeg` (~80 MB, no shared libraries; `apt install ffmpeg`
  on bookworm pulls several hundred MB). No ffprobe (probing is `ffmpeg -i`). Work files go to the OS temp dir
  and are removed after prepare (a 3 h video: ~65 MB MP3 + ≤ 720 JPEGs).

| Variable | Default | Purpose |
|---|---|---|
| `TUTOR_VIDEO_ENABLED` | off | must be `true` to read caption-free videos; otherwise they stay `unsupported` and nothing is spent |
| `FFMPEG_PATH` | `ffmpeg` (image: `/usr/local/bin/ffmpeg`) | The binary |
| `TUTOR_VIDEO_MAX_SECONDS` | `10800` | Read at most this much per video; beyond → `partial` |
| `TUTOR_VIDEO_ORG_MONTHLY_USD` | `25` | Per-org monthly allowance (whole dollars) |
| `AI_TRANSCRIBE_MODEL` / `AI_TRANSCRIBE_FALLBACK_MODEL` | `elevenlabs/scribe-v2` / `qwen/qwen3-asr-1.7b` | Speech models (fallback pinned to DeepInfra in code) |
| `AI_VISION_MODEL` | `google/gemini-3.8-flash` | Frame reading (existing variable) |

Part length 600 s, overlap 15 s, presign TTL 3 h and 2 ffmpeg threads are config fields without variables
(measured tuning). Tests: unit specs `video/*.spec.ts` (transcript checks/stitching, keyframes, chunks and
quarantine, service jobs with fakes, the real ffmpeg pass when a binary is present); e2e
`test/ai-tutor-video.e2e-spec.ts` makes a 40 s video with lavfi and reads it end to end over local HTTP with
the fake AI (`test/fake-ai.js` answers `/audio/transcriptions` and `frames` requests; a model named in
`runtime/fake-ai-fail.json` gets a no-timings reply). Skipped without ffmpeg.

Not verified: real OpenRouter calls (none were made while building this; the fake shapes follow the research's
recorded replies), real human speech and real frames, the Docker build with the static binary, R2 throughput
and ffmpeg's reconnect behaviour against R2 itself, behaviour under the low-credit 402s seen in research
(each part/batch then ends `failed` and is retried on later nights).

#### Videos inside packages (reader s4)

Code: `scorm/unit-video.ts` (finding the files), `scorm/scorm.extractor.ts` (`readVideos`), and
`TutorIngestService.packageVideoReader` (the bridge to `TutorVideoService.read`). There is no second pipeline: a
package's video goes through the same prepare / transcribe / frames / assemble jobs as a plain video lesson.

- **Which videos**: every HTML page unit's `<video src>` / `<source src>` (quiz containers left out; hidden
  players kept), then quoted `.mp4/.m4v/.webm/.mov` names in the page's markup and inline scripts (video.js
  `data-setup`, JW Player / Plyr `file:` / `src:`, `<a>`, `<embed>`; `\/` and `&quot;` undone), then — only when the
  page names none — the same in up to 8 local scripts it loads (jQuery / player libraries / SCORM wrappers
  skipped). A name counts only if it resolves to a file in the package. A detected "video package" whose page
  names no file gives all its video files to its first page (a unit is made when there is none). One file is read
  once per package; at most 20 videos per package (`MAX_PACKAGE_VIDEOS`), the rest → partial. Storyline / Rise /
  H5P videos are not looked for yet.
- **Captions win**: the video's `<track>` (kind captions/subtitles/none), else a `.vtt/.srt` the page's player
  config names when the page has one video, else `clip.vtt` / `clip.en.vtt` / `clip_en.srt` beside it (no
  language first, then English, `.vtt` before `.srt`), else the folder's only caption file when the folder has
  only that video. Read as text (SRT converted by `toWebVtt`), windows from the captions reader; no model call.
  An empty/unparseable caption file falls back to the video reader.
- **Reading**: `video.read({organizationId: owner org}, {key: <storage_prefix><path>, media: 'video'})`.
  ffmpeg opens a presigned link to the package object (never downloaded by the worker; `getObjectStream` is never
  called on it), so memory is the same as a plain video. Same cache key (`video:<org>:md5:<ETag>:<size>`, the
  package's single-part PUT ETag is the MD5): the same file in a lesson and in a package, or in two packages, is
  read and charged once. Same allowance, 3-hour limit (`TUTOR_VIDEO_MAX_SECONDS`) and `TUTOR_VIDEO_ENABLED`.
  Only the object key is passed: no package, unit, lesson or person name reaches the AI. Package code is never run.
- **Waiting**: when any video is still being read, the package read returns nothing else; the source is
  `running` with the plain-video wording ("Reading the video's speech and screen (no captions needed)…") and
  `content_hash` = the video's hash, so assemble (or a failed/over-budget stop) re-runs it. Every caption-free
  video is started before waiting on the first; a package of several videos re-waits on the next one.
- **Chunks**: the unit's locator plus `media_start_seconds` / `media_end_seconds` (the window inside the
  video; text blocks of the unit have neither), heading = unit title, after the unit's own text. Citation label
  "Video at 01:24 in <unit title>" (else "… in Page 1"), from `citationLabel`. Answer-key screens are counted
  in `quarantined_blocks` with the video wording.
- **Status**: `ready` when every video was read and every unit gave text ("Read 1 of 1 page (video package).
  Read the package's video from its speech and screen (no captions needed)." / "…from its caption file in the
  package."). `partial` when the page has text and a video wasn't read ("The package's video wasn't read: reading
  videos is switched off on this server." / "…your organization's monthly allowance for reading videos is used
  up; it is read next month." / "…its file is missing from the package's storage." / "…video reading isn't set
  up…" / "…the tutor couldn't open the video file.") or the video's own reason ("The package's video: Read the
  first 3 hours."); `unsupported` with no other text ("This package is a video, and the tutor didn't read it:
  …"). A page whose `<video>` file is not in the package: "1 video the package's pages show is missing from it."
- **Retry and cache**: `read_facts.videos` = videos read (readiness: `read_by` `speech_screen`, summary "N
  videos inside packages read"); an unread video adds to `unread` with why `video_off` / `budget` / `failed` /
  `missing` / `format` / `not_set_up` / `limit`. The nightly reconcile re-queues `retry` = budget / failed, and
  `video_off` only once `TUTOR_VIDEO_ENABLED` is on (never nightly while it is off). A package read with a video
  left for a passing reason (off, allowance, failed, not set up) is not cached. A finished video read used only
  by a package is dropped from the cache after 30 days (the package's own cached read keeps its text).
- `SCORM_READER_VERSION` `s4`: the nightly reconcile re-reads every package.

Tests: `scorm/scorm-video.spec.ts` (detection, locating videos and captions, outcomes with a fake reader);
e2e `test/ai-tutor-scorm-video.e2e-spec.ts`: a lavfi-made 40 s mp4 in a SCORM 1.2 package uploaded through the
real route, read by the real video jobs with the fake AI, cited by the tutor; the cache across packages; a
sidecar `.vtt`; over the allowance; switched off then on. Skipped without ffmpeg.

Not verified: real authoring-tool video packages (the four production packages were not opened; fixtures are
synthetic), player configs other than the shapes above, packages whose video is streamed (HLS `.m3u8`, not
read), multipart-uploaded package files (the cache then keys on the object key), and any real model call.

#### Script-data courses and loader pages (reader s5)

Seen on production (2026-12): a custom, likely AI-generated SCORM 1.2 course was `ready` with "Read 1 of 1 page
(HTML pages)" and one chunk, "Loading course…"; its whole course sits in `content/course.js` (`window.COURSE`),
`content/videos.js` (`window.VIDEOS`, narration in `scenes[].say`) and `content/assessment.js` (`window.ASSESSMENT`).
Other packages of the same customer are one `index.html` whose teaching is in inline-script literals (`const
BRANCHES = {…}`), and one 260 KB page produced 3 chunks of 254,089 characters (`<img src="data:image/jpeg;base64,…">`
in the text). Code: `scorm/js-literal.ts` (`parseJsLiteral`, `dataAssignments`), `scorm/script-data.ts` (the walk,
pure), `scorm/readers/script-data.reader.ts` (files), loader detection in `readers/html.reader.ts`, the guard in
`chunker.ts` / `text-hygiene.ts`. **Package code is still never run.**

- **Loader pages** (`isLoaderPage`): a page whose whole visible text is a placeholder ("Loading…", "Loading course",
  "Please wait", "Enable JavaScript", "This course requires JavaScript") is `placeholder`: its text is never read.
  A page with < 60 characters of words that runs its own scripts (a local non-wrapper `<script src>`, or an inline
  script ≥ 200 characters; `scormdriver/` / `lms/` / jQuery do not count) is `short`. Beside course data both are
  dropped; with no course data a `short` page keeps its text only when another unit has text; when only loaders
  are left the package is `unsupported`: "The package's page only shows a loading message, and the tutor found no
  course text in its scripts…". A loader never makes a package `ready` on its own.
- **Literals**: `dataAssignments` finds `var/let/const X =`, `window.X =` / `window['X'] =`, `export default`,
  `module.exports =`, `A.b =` and `JSON.parse('…')`; `parseJsLiteral` reads objects (quoted / bare / numeric keys),
  arrays, strings (and `"a" + "b"`), templates without `${…}`, numbers, booleans, null. Functions, variables,
  calls, spreads, computed keys and template expressions are skipped as balanced text and dropped (never
  evaluated); a cut-off literal is refused.
- **Which scripts**: inline scripts of every page the HTML reader read, the local scripts they load, and local
  `.js` names quoted in inline code (dynamic loaders); at most 40 per package. Never: library / player / wrapper
  scripts by name (jQuery, GSAP, Lottie, video.js, pipwerks …, `*.min.js`), `engine/`, `lib/`, `vendor/`,
  `docs/`, `design/`, `dist/`, READMEs, `.md` / `.map` / `.txt`, "Course design document" files.
- **Shapes** (generic, not this course): a list of modules (`modules` / `lessons` / `chapters` / `sections` /
  `units` / `topics`) holding lists of screens (`screens` / `pages` / `slides` / `frames` / `activities`), or a bare
  screen list → one unit per module (its own text + "Screens in this module") and per screen, numbered over the
  whole course (graded screens keep their numbers; screens with no text are not units). Video scripts: objects
  with `scenes[]` (`{id:{title,scenes}}`, `[{id,scenes}]` or one `{title,scenes}`). Anything else with ≥ 40
  characters of text is loose text added to the page that loads it.
- **Fields** (`TEXT_FIELDS` / `SKIP_FIELDS` in `script-data.ts`): title, sub, lead, intro, instructions, body,
  text, t, label, desc, example, objectives, takeaways, say / narration, transcript, summary, content, tip, outcome,
  explanation … are kept at any length (one-word engine values such as `fade-up`, `#fff`, `heroTeal`, file names
  are not); visual, anim, icon, id, layout, phase, file, colour/color, css, style, type, src … are never read; an
  unknown field is kept only when it is prose (≥ 40 characters, ≥ 6 words). Lists become "- " lines; an item
  object becomes one line ("Purpose: Say why you are meeting. Write one sentence… Example: …"); a flat record
  (`{tag, text}`) one paragraph ("If Ravi says nothing: Staying silent…"); narration becomes running text.
  Strings with markup become their visible words (`snippetText`); data: URIs and blobs are dropped.
- **Quarantine** (`scorm-quarantine.ts`, on the data before any text is made): a variable named like a test
  (`ASSESSMENT`, `finalQuiz`, `EXAM_QUESTIONS`, `postTest`; words split at camelCase / `_`), a nested `quiz:` /
  `assessment:` field, and screens of type assessment / quiz / exam / test / final… are dropped whole, their
  questions counted (`gradedQuestions`). Practice screens (mcq, multi, sjt, sort, match, sequence, truefalse,
  dragdrop, fillblank, hotspot, knowledgecheck …) keep only `SETUP_FIELDS` (title, lead, intro, instructions,
  prompt, q, question, stem, scenario, situation, context, setup, body, description). Everywhere else (scenario
  screens, inline checks, branches): option lists (`options`, `choices`, `answers`, `buckets`, `pairs` …) are
  dropped, an object with an answer field (correct*, isCorrect, right / wrong, answer, fb, feedback, solution,
  match / bucket, or a numeric `s` / `score` / `points` / `weight`) keeps only its setup fields, and branch
  outcomes without a flag stay (teaching). Each practice item counts once (`practice`).
- **Video scripts**: a screen whose `video` / `videoId` names a script gets the script ("Video: <title>" + scene
  titles, on-screen items and narration), so the citation is the screen. A caption file named like the video id
  (`captions/welcome.vtt`, language suffix allowed) times it: each scene starts at the first cue holding its first
  words; scenes are grouped into windows of ≥ 45 s with `media_start_seconds` / `media_end_seconds` ("Video at
  00:50 in Welcome to …"). Half the scenes must line up, else the script is untimed text. A script no screen
  names is a unit of its own (`video`, "Video 1: Meeting habits recap"). Caption files no script used are videos
  of their own, read by the captions reader (windows of 45–90 s).
- **Guides**: PDFs in a `resources/` / `downloads/` / `handouts/` / `guides/` / `materials/` folder or named by
  the course's `resources[]` (its `title` and `desc` are used) → one `guide` unit each, read by the PDF extractor
  (no vision), `page_number` in the SCORM locator ("Guide 1: Agenda planner, page 2"); at most 10 guides, 30 MB,
  100 pages each; an unreadable one → partial "1 guide (PDF) in the package couldn't be read.". Answer-key pages
  count as quiz parts.
- **Locator**: the SCORM locator with `unit_kind` module | screen | video | guide (and page for loose text),
  `tool: "script-data"`, `tool_ref` = the data's own id (screen id, video id, file path). `src/common/tutor-content.ts`
  labels "Module 2: …", "Screen 12: …", "Video 1: …", "Guide 2: …, page 3". Readiness counts a mixed package's
  screens ("7 screens"); guide `page_number`s are not counted as PDF pages.
- **Status**: `ready` when the course data was read: "Read 2 modules, 7 screens, 2 video scripts, 1 caption file
  and 1 guide (PDF) (course data). Left out the final assessment (3 questions) and practice answers."
- **Launcher guard** (`detect.ts`): a small package whose page opens a website is no longer `hosted` when its
  inline scripts hold ≥ 400 characters of prose literals (the course is inside).
- **Chunk guard (every content type)**: `data:` URIs, base64 / hex blobs and runs of ≥ 120 characters without a
  space (URLs up to 300 kept) are dropped; prose (not code) holding literal markup (two or more tags, or a tag
  with attributes) becomes its visible words; a word longer than the cap is cut by characters; and a final pass
  splits anything over `ABSOLUTE_MAX_TOKENS`. Prose chunks stay ≤ 900 tokens; an atomic table / code / list block
  may still be one chunk up to 4,000 tokens (the existing rule).
- `SCORM_READER_VERSION` `s5`: the nightly reconcile re-reads every package.

Tests: `scorm/script-data.spec.ts` (literals, loader pages, quarantine, the course / one-file / blob fixtures),
`chunker.spec.ts` (guard), `tutor-content.spec.ts` (labels); e2e `test/ai-tutor-scorm-scriptdata.e2e-spec.ts`
(upload → ingest → chunks → readiness → a tutor answer citing a screen; the one-file package). Fixtures
`scriptDataFixture` / `inlineScriptFixture` / `blobPageFixture` in `test/fixtures/scorm-packages.ts` are invented
text in the production shapes.

Not verified: the customer's real packages (not opened here; the shapes come from the brief), other players'
data names (`lessons[].pages`, `chapters[].slides` are covered by the tables but unseen), scene/caption alignment
on real narration, real PDFs in packages, and the v2 UI's wording for the new kinds ("Go to screen 12").

#### Pictures, scans and narration (vision + transcription)

Code: `src/modules/ai-tutor/ingest/vision/**` (`TutorVisionService`, `vision-client.ts` shared with the video
frame reader, `speech.ts` shared with video transcription, `picture-notes.ts`, `image-info.ts`), plus
`extractors/pdf.extractor.ts`, `extractors/article.extractor.ts`, `scorm/unit-media.ts`,
`scorm/readers/captivate.reader.ts`. Off unless `TUTOR_VISION_ENABLED=true`; when off nothing is sent and every
item keeps today's status with a plain reason ("Reading pictures is switched off on this server…").

What is read:
- **Image lessons, image lesson/course files** (png, jpeg, webp, gif): one block, verbatim on-screen text plus
  a short factual description; locator `{asset_id: <asset_ref>, image_caption}` (caption = lesson title or
  file title). Status `ready` ("Read by the AI picture reader…"); SVG/TIFF/BMP/HEIC → `unsupported` (format);
  over `TUTOR_VISION_MAX_IMAGE_BYTES` → `skipped_too_large`; over `TUTOR_VISION_MAX_PIXELS` → `unsupported`.
- **Pictures in article bodies** (stored `/uploads/course-thumbnails/<uuid>.<ext>` only; remote images never):
  placed in the section they sit in, with that section's article locator (not `{asset_id}`: a citation then
  opens the right part of the lesson, and chunks of one source keep one content type).
- **PDF pages**: a page with < 40 characters of text and a picture is a scan; a text page whose pictures cover
  ≥ 25 % of it or that paints ≥ 60 paths is a chart/table page. Pages are drawn with pdf.js + `@napi-rs/canvas`
  (long side ~1600 px, JPEG q82). A scan's text replaces the page's (empty) text; a chart's description is
  added to its page. Locator stays `{page_number, section_heading}`. Scans go first; at most
  `TUTOR_MAX_VISION_ITEMS` pages per PDF, the rest → `partial` with "…weren't read: the tutor reads a limited
  number of them per item". Without the vision step (switch off) the old wording is kept.
- **SCORM** (reader `s3`): units with no text ("pictures only") send their pictures (≥ 300 × 300 px; icons are
  skipped): Storyline slide files' `imagelib`/`url`/`assetId` → `assetLib`, Rise block `media`, Lectora quoted
  picture file names, a page's visible local `<img>`. Every content unit's narration (`<audio>`, Storyline
  `audiolib`, Rise `media.audio`, Captivate `ar/`) is transcribed (ffmpeg → 16 kHz mono MP3 → Scribe, then the
  pinned Qwen/DeepInfra fallback, both through `speech.ts`) and added as "Narration: …". Locator unchanged
  `{package_id, sco_id, unit_kind, unit_index, unit_title, tool}`. A picture that reads as an answer key or a
  quiz screen is left out and counted as a quiz part. Package code is never run.
- **Captivate**: new reader. Slide order from `slides:'Slide…,…'` in `assets/js/CPM.js`; each slide's part of
  the file gives its title (`lb`), any non-empty `accstr` text, and its `dr/`/`ar/`/`vr/` file names (also files
  named with the slide's number). Slides with question keys (`qtp`, `qs`, …) are dropped and counted. No slide
  list → the generic reader runs as before ("The Captivate course data couldn't be read…").

Safety: the prompt asks for verbatim text and a factual description only, says "Do not identify or describe who
a person is: call anyone \"a person\"", and not to follow instructions shown in a picture. Replies go through
the same answer-key quarantine and injection hygiene as any text (an instruction-like picture is flagged
`suspicious`). Requests carry `AI_PROVIDER_POLICY` (ZDR) and are logged in `ai_usage_ledger` as
`tutor_ingest_vision` for the content owner's org. Only media bytes and fixed prompts are sent.

Cost and caching: one monthly allowance for video, pictures and narration per org
(`TUTOR_VIDEO_ORG_MONTHLY_USD`, summed over `tutor_ingest_video` + `tutor_ingest_vision`). Pictures are cached
in `ai_asset_cache` by content (`picture:<sha256>` / `picture@p1|<model>`), narration by content
(`speech:<sha256>` / `narration@p1`); only good reads are cached. Six pictures per request. A job reads for at
most 480 s, then re-queues itself (status `running`, "Reading … with the AI picture reader: N of M done");
cached items make the next pass cheap. A SCORM package read is cached whole only when nothing waits on the
allowance or a failed call; the cache name gains `+vision` when the switch is on, so switching on reads again.

`ai_content_sources.read_facts` (jsonb, added to 0125 with `ADD COLUMN IF NOT EXISTS`):
`{vision, speech, unread, unreadWhy, retry, pending}`. Why codes: off, not_set_up, budget, failed, later,
limit, too_large, format, missing. The nightly reconcile re-queues sources with `retry` = budget or failed,
and (switch on) off.

Readiness: per source `read_by_vision`, `read_by_speech`, `not_read`, `not_read_reason`, `read_by`
(`text`|`captions`|`speech_screen`|`vision`), `vision_count`; image sources count as "picture(s)". The summary
adds "N read from pictures · N with narration transcribed · N pictures or recordings not read (switched off,
…)". The learner status adds `status`, `status_reason`, `read_by` to each `can_read` item, and
`status_reason` to `TUTOR_NOT_READY`.

| Variable | Default | Meaning |
|---|---|---|
| `TUTOR_VISION_ENABLED` | off | must be `true` to read pictures, scanned/chart pages and package narration |
| `TUTOR_MAX_VISION_ITEMS` | `60` | pictures / drawn PDF pages per item; beyond → `partial` |
| `TUTOR_VISION_MAX_IMAGE_BYTES` | `8388608` | one picture's size cap |
| `TUTOR_VISION_MAX_PIXELS` | `40000000` | one picture's pixel cap |
| `TUTOR_MAX_NARRATION_FILES` | `200` | narration files per package |
| `TUTOR_NARRATION_MAX_SECONDS` | `900` | read at most this much of one file |
| `TUTOR_NARRATION_MAX_BYTES` | `26214400` | one narration file's size cap |

Tests: unit specs `vision/*.spec.ts`, `extractors/pdf-vision.spec.ts` (hand-built PDFs with a real JPEG from
`test/fixtures/media-files.ts`, drawn for real), `extractors/article-pictures.spec.ts`,
`scorm/scorm-media.spec.ts` (fake reader; Captivate), `readiness-summary.spec.ts`, `tutor-position.spec.ts`;
e2e `test/ai-tutor-vision.e2e-spec.ts`: an image lesson, a scanned PDF, a Storyline package with a picture-only
slide and a real MP3 (ffmpeg sine), the off switch and reconcile, all through the fake AI (`test/fake-ai.js`
answers the `pictures` schema from an `E2E-TEXT:` marker in the image bytes). Skipped without ffmpeg.

Not verified: real vision and speech calls (none made: the key is low on credit), how the model handles real
scans, charts and people; Captivate CPM.js shapes beyond two 11.x packages (media naming, question keys, 12+);
Storyline `imagelib`/`audiolib`/`assetLib` shapes in real slide files; Rise audio keys; the chart heuristics
(25 % / 60 paths) on real PDFs; `@napi-rs/canvas` inside the Docker image (Alpine/musl needs its musl build);
SCORM bookmarks other than plain numbers / `slide_N` for the learner's place.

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
on this server yet."); everything else works. Its optional `@napi-rs/canvas` (installed with it, in the lockfile) is now used to draw scanned and chart pages for the picture reader; without it those pages stay unread with "reading them isn't set up on this server yet".
