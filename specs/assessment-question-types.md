# Spec: Assessment question types, Ordering and Free text

Course management brief item 8 (2026-12-11). Migration `0111_ordering_free_text_pending_review.sql`.

## 1. Goal

Two more question types for admins building assessments. **Ordering** is auto-graded.
**Free text** is graded by a person: an attempt containing one waits in `pending_review`
until an admin or trainer grades it. Pass, fail and course completion wait for that grade.

## 2. Scope

**In scope:** the two types in `src/common/assessment-questions.ts`, building and editing
them, taking them, the attempt `status`, the grading queue, the grade, and the learner's view
of one graded attempt.

**Out of scope:** partial credit (owner decision: ordering is all or nothing, and a free-text
answer is right or wrong like every other question). A "graded" notification to the learner
(it would add a type to the notification catalogue and its browser mirror). The v2 UI mirror
`lib/content/lesson-content.js` (`QUESTION_TYPES`): not changed here, so the UI does not
offer the types yet. CSV import/export columns (UI work).

## 3. Data model (0111, additive, idempotent)

| Table | Column | Notes |
|---|---|---|
| `assessment_options` | `correct_position integer` | Ordering only, 1 = first. Null for other types. |
| `assessment_questions` | `model_answer text` | Free text only, optional. Grader-only. |
| `assessment_questions` | `max_length integer` | Free text only. Default 2000, at most 5000. |
| `user_assessment_attempts` | `status text NOT NULL DEFAULT 'graded'` | `graded` or `pending_review` (CHECK). Every existing row is `graded`. |
| `user_assessment_attempts` | `graded_by integer → users ON DELETE SET NULL`, `graded_at timestamptz`, `feedback text` | Set by the grade. |
| `user_assessment_answers` | `answer_text text` | Free text: what was typed (trimmed). Ordering: the submitted option ids as JSON. |
| `user_assessment_answers` | `feedback text` | The grader's note on one answer. |

Partial index `idx_attempts_pending_review (organization_id, submitted_at) WHERE status = 'pending_review'`.
Permission `grade_assessments` granted to every org's system admin role (perm_version bump).

## 4. API contract

Question payload (existing `POST /api/admin/assessments/:id/questions`, `PUT /api/admin/questions/:id`):

- `question_type: 'ordering'`: `options[]` (at least 2). Each option may carry `correct_position`
  (1..n, each once). Send it on all options or on none; none means the order sent is the right order.
  `is_correct` is ignored. The admin read returns the options sorted by `correct_position`.
- `question_type: 'freetext'`: `model_answer` (optional, up to 5000 chars) and `max_length`
  (1..5000, default 2000). `correct_answer` and `options` are ignored. On PUT an omitted
  `model_answer` or `max_length` keeps the stored value; `model_answer: null` clears it.
  Changing a question to another type clears both.

Learner reads (`GET /api/learner/assessments/:id`, admin preview) never include
`correct_position`, `model_answer`, `is_correct` or `explanation`. Ordering options come in
alphabetical order. Free text carries `max_length`.

Answer payload (`POST /api/learner/assessments/:id/attempt`):

- Ordering: `{ question_id, ordered_option_ids: [first, second, ...] }`. Foreign ids are dropped.
  Right only when the whole sequence matches.
- Free text: `{ question_id, answer }`. Longer than the question's `max_length` → 400, nothing recorded.

Attempt result adds `status` (`graded` | `pending_review`) and `pending_review` (boolean).
While pending: `is_passed: false`, `score`/`percentage` count the auto-graded questions only,
and the review's free-text rows have `is_pending: true` and `model_answer: null`. An ordering
row has `correct_order` and `selected_order`. A blank free-text answer needs no review: it is
wrong and does not make the attempt pending.

| Method | Path | Auth | Request | Response |
|---|---|---|---|---|
| GET | `/api/admin/assessment-attempts/pending` | `grade_assessments` | `?assessment_id=&course_id=` (id or UUID, optional) | `{ attempts: [{ id, status, submitted_at, learner {id,name,email}, assessment {id,public_id,title}, course {id,public_id,name}, score, total_questions, percentage, answers_to_grade }] }` oldest first, max 500 |
| GET | `/api/admin/assessment-attempts/:attemptId` | `grade_assessments` | | `{ attempt: {..., learner, graded_by}, answers: [{ question_id, question_text, question_type, answered, answer_text, selected_option_id, is_correct, feedback, model_answer, max_length, needs_grading }] }` |
| POST | `/api/admin/assessment-attempts/:attemptId/grade` | `grade_assessments` | `{ answers: [{ question_id, is_correct, feedback? }], feedback? }` | 200 `{ attempt: { status: 'graded', score, percentage, is_passed, feedback, graded_by, graded_at, ... } }`; 400 when a free-text answer is missing, repeated or not in the attempt; 404 another org's or missing; 409 already graded |
| GET | `/api/learner/assessments/:assessmentId/attempts/:attemptId` | learner, own attempt | | `{ attempt, answers: [{ ..., is_pending, is_correct, feedback, correct_answer, model_answer (only once graded), explanation }] }` |

Also: learner list rows gain `has_pending_review`; `best_score` ignores pending attempts;
`GET /api/learner/assessments/:id/attempts` rows carry `status`, `feedback`, `gradedAt`.

`grade_assessments` is an admin-portal permission, so a Trainer (or any) role given it in the
roles matrix reaches the three grading routes and nothing else (§10.65).

## 6. Acceptance criteria

1. Both types can be created, edited, taken and scored. (e2e `assessment-question-types`)
2. Ordering is all or nothing; the learner never receives `correct_position`.
3. A learner never receives `model_answer` before the attempt is graded.
4. An attempt with an answered free-text question is `pending_review`, not passed, issues no
   certificate and fires no completion side effect.
5. Grading recomputes the score from every answer; a pass completes the course through the
   same hook as an auto-graded pass (`AssessmentsService.onAttemptPassed`: certificate
   auto-issue, journey progress, competencies), and points follow from `is_passed`.
6. A second grade, including a concurrent one, is 409 and fires nothing: the attempt update is
   conditional on `status = 'pending_review'`.

## 7. Human checkpoints

Migration 0111. Learner PII in the grading queue (name, email, written answers): only holders
of `grade_assessments` in the same organization.

## 8. Risks / later

- Reports and analytics that average `percentage` or count `is_passed = 0` read a pending
  attempt as a provisional, failed-looking row until it is graded.
- Points dated by `submitted_at` keep the submit time, not the grade time.
- A changed course completion rule (item 6) that reads `percentage` must ignore
  `status = 'pending_review'` attempts, or a provisional score could satisfy a `min_score`.
