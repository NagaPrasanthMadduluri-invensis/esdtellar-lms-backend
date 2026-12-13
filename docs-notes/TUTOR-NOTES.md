### AI tutor: answering (retrieval, broad questions, small talk, grounding)

Ingestion is in INGEST-NOTES.md. This file is about one tutor turn (`TutorService.answerTurn`), shared by the
learner's `ask()` and the admin `preview()`. Prompt version `tutor-2026-12-13.1`.

#### Why (production, 2026-12-13)

Retrieval is keyword-only in production (Postgres full text; no pgvector). "What i learned in this course ?"
shares no words with the content, so nothing was found and the learner got "I couldn't find that in its lessons".
Separately, good model answers were thrown away by the sentence-level grounding check, and "hi i have one more
doubt" / "So no AI" were sent to retrieval and refused.

#### Order of a turn

1. **Small talk** (`tutor-small-talk.ts`): the whole message must be greetings / "I have a doubt" / "what can you
   do" / "are you AI" / thanks / ok / bye (plus fillers like "sir", "please"). A greeting followed by anything else
   is a real question. Reply is fixed text, follow-ups are built from the lesson's section titles
   (`lessonSections`, no model call). No retrieval, no model call, **no daily allowance taken** (checked before
   `takeMessage`); both turns are still stored so the conversation reads in order. Answer is `grounded: true` with
   no citations (the v2 panel shows `grounded: false` as "Not covered in this course"). Skipped when the learner
   highlighted text.
2. **Broad question** (`classifyBroadQuestion`, `tutor-overview.ts`): deterministic, English. Typos: doubled
   letters collapsed ("leaarned"), one edit allowed on words of 5+ letters against a small vocabulary only, with a
   list of real words that must not be read as typos ("learner"). Broad only when the question names **no topic**:
   "summarise this lesson" is broad, "summarise the escalation steps" is a normal question. Scope: course words
   ("course", "whole", "everything", "so far", "module") → course; else lesson; "what did I learn" with no scope →
   course. `personal` = the learner asks what *they* learned. Skipped when text is highlighted.
   - Lesson scope: `chunkIndex` (chunk positions, no text) for the current lesson in document order
     (source, chunk id), `sampleEvenly` up to 10: the lesson is cut into equal stretches and each gives its first
     section start (new source, heading or section), else its first chunk. A lesson with nothing readable falls
     back to course scope.
   - Course scope: `courseOutline` = module + lesson titles in course order, only `lessonIds` (learner: the
     unlocked lessons from `lessonAccess`; preview: every live lesson), active lessons in active modules, org
     content scope, **never `quiz` lessons**. Chunks: `sampleAcrossLessons` up to 16, fair share per lesson,
     lessons sampled evenly when there are more lessons than slots. Course-wide files (`lesson_id NULL`) are not
     sampled.
   - Personal: basis `completed` when the learner asked what they learned and has completed lessons in the
     outline (`progress_status` from `lessonsWithStatus`, i.e. `user_lesson_completions` + SCORM tracking); only
     those lessons are sampled; the model is told to start "From the lessons you've completed:". No completed
     lessons → basis `available`, `completed="0"`. Preview → basis `all` (an admin has no progress). Only ids and
     titles are used; no names or emails.
   - Budget: the same 6,000 tokens. The outline's size is taken off first; each picked chunk is trimmed
     (`trimToTokens`, at a sentence end, marked "…") to an equal share, max 600 tokens. More, shorter excerpts
     than a normal turn (doc 04 says ≤ 8 chunks; broad questions use 10/16 inside the same token budget).
   - Prompt: `<overview_request scope basis completed partial/>` and `<course_outline>`; system prompt gets the
     BROAD QUESTIONS rules (3–6 cited bullets, no invention, outline is not citable, say when only part is
     readable). Hint-only mode keeps its rules and adds "name topics, don't restate rules/thresholds".
3. **Normal question**: keyword (+ vector where present) + chunks at the learner's position, as before. If keyword
   and vector both return nothing, **one wider pass**: `widerQueryTerms` (content words OR-ed, plus `abcde:*`
   prefixes for words of 6+ letters) and `chunksNearPosition` (current lesson: nearest video time / page / SCORM
   unit, else the lesson's opening chunks). Only then the not-covered fallback; the model can still answer
   NOT_COVERED for the wider excerpts.

All chunk reads go through `scopeFilter`: course id, the given lesson ids (or course-wide), owner org in
(org, platform), and now also **never a chunk of a `quiz` lesson** (defence in depth: ingest never reads them).
Answer-key quarantine happens at ingest, so quarantined text is never a chunk.

#### Grounding by block (`tutor-grounding.ts`)

- Blocks = paragraphs (blank-line separated) and list items. A block is cited when its last factual sentence
  carries a valid handle, or more than half its factual sentences do. So "two sentences, then [[c1]]" is cited.
- Exempt blocks: lead-ins ending in ":" (≤ 160 chars), headings, bold titles, questions back to the learner,
  "not covered" notes, "could only read part" notes, "you haven't completed".
- Invented handles are removed (and counted); no valid handle at all → `no_citations`.
- Uncited share of factual blocks ≤ 0.34 → `ok`. Above it: if cited blocks are at least a third of the factual
  ones, uncited blocks are dropped and the rest shown (`trimmed`; a lead-in whose bullets were all dropped goes
  too); otherwise `too_many_uncited`.
- Log line per turn (counts only, never text): `tutor grounding outcome=<ok|trimmed|empty|not_covered|
  no_citations|too_many_uncited|no_chunks> org feature mode broad wider chunks blocks factual cited dropped
  invented citations`. A not-covered reply is traceable by org + time.

#### Tests

Unit: `tutor-overview.spec.ts` (classifier positives/negatives/typos, sampling, budget, wider terms),
`tutor-small-talk.spec.ts`, `tutor-pure.spec.ts` (block grounding from realistic answers, prompt).
E2E: `test/ai-tutor-overview.e2e-spec.ts`. The fake model (`test/fake-ai.js`) now answers an
`<overview_request>` with a lead-in plus one cited bullet per excerpt (max 6), and says NOT_COVERED when none of
the question's content words (5-letter prefix) appear in the excerpts, like a real model.

#### Not verified

- Real models' recap quality and how often they follow "handle at the end of every paragraph/bullet"
  (only the fake model was called).
- The classifier on real learner phrasing beyond the listed examples; non-English questions are never broad.
- Document order = `source_id, id`; assumes chunk ids are written in reading order (ChunkWriter does).
