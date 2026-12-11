# Spec: Course management backend (brief 2026-12-11, items 1, 2, 3, 5, 6)

## 1. Goal
Server support for the v2 admin course builder: the course UUID on every single-course response,
a certificate on/off switch and learning objectives, a Text / Article lesson type, a per-lesson
completion method, and custom course completion rules. Admin-facing configuration; learner-facing
effects (player, course page, completion).

## 2. Scope
**In scope:** items 1, 2, 3 (certificate_enabled + learning_objectives), 5, 6 of the brief.
**Out of scope:** course Level (removed from the product 2026-12-08), item 4 (availability),
7 (limits, parked), 8-11 (other agents). The v2 UI mirrors are not changed (additive values).

## 3. Data model
| Migration | Change |
|---|---|
| 0105 | `courses.certificate_enabled integer NOT NULL DEFAULT 1`, `courses.learning_objectives jsonb NOT NULL DEFAULT '[]'` |
| 0106 | `lessons.body_html text` (sanitised HTML of a `text` lesson) |
| 0107 | `lessons.completion_method text NULL`, `lessons.completion_threshold integer NULL`; table `lesson_views` (first open per learner per lesson) |
| 0108 | `courses.completion_rule jsonb NULL`; table `course_completions` (one row per org/user/course, `by_rule boolean`) |

All additive, no backfill. Existing rows behave exactly as before.

## 4. API contract (fields added to existing endpoints)
| Endpoint | Change |
|---|---|
| `POST /api/admin/courses`, `GET/PUT /api/admin/courses/:id` | `course.public_id`, `certificate_enabled` (bool, default true), `learning_objectives` (string[], max 10 x 200; null clears), `completion_rule` (object or null). Omitted keys on PUT keep the stored value. |
| `POST /api/admin/courses/:id/lessons`, `POST /api/admin/modules/:id/lessons`, `PUT /api/admin/lessons/:id` | `content_type: 'text'` with `body_html` (max 50,000 chars, sanitised); `completion_method`, `completion_threshold`. Responses are the Drizzle row (`bodyHtml`, `completionMethod`, `completionThreshold`). |
| `GET /api/admin/courses/:id/lessons` | rows carry `body_html`, `completion_method` (stored, null = default), `completion_threshold`, `completion_method_effective` |
| `GET /api/learner/lessons/:id` | `lesson.body_html` (text only), `lesson.completion_method` (effective), `lesson.completion_threshold` |
| `POST /api/learner/lessons/:id/complete` | 409 `{ message, code: 'LESSON_COMPLETION_NOT_MET' }` while the lesson's method is not met |
| `GET /api/learner/courses/:id` | `course.learning_objectives`, `course.certificate_enabled`, `course.completion_rule` (raw row); status honours the rule |

### Text body sanitising (`src/common/lesson-html.ts`, sanitize-html 2.17.5)
Allowed: h1-h6, p, br, hr, div, span, lists, a (http/https/mailto, forced `target=_blank rel="noopener noreferrer"`),
strong/b/em/i/u/s/sub/sup/mark, blockquote, code, pre, tables, img/figure/figcaption.
Images only from our own storage (`/uploads/course-thumbnails/<uuid>.<ext>`). Everything else, including
scripts (with contents), styles, iframes, inline `on*` handlers and `style`, is removed.

### Completion methods (`src/common/lesson-completion.ts`)
| Method | Types | Server rule on POST complete |
|---|---|---|
| null (default) | all | today's behaviour, never blocks |
| `opened` | non-package | accepted (player completes on open) |
| `manual` | non-package | accepted (player shows "Mark as complete") |
| `viewed_percent` | video | watched_seconds >= threshold% of video_duration_seconds; unmeasurable (linked) video accepted |
| `time_spent` | non-package | minutes: watch time for video, time since first open (`lesson_views`) otherwise |
| `package_reported` | scorm | refused; the package reports completion |

A type change that leaves an impossible stored method resets it to null.

### Completion rules (`src/common/completion-rule.ts`)
`{ "lessons": "all" | { "percent": 1-100 }, "assessments": "all" | [{ "assessment_id", "min_score"? }] }`.
Omitted parts default to `"all"`; `assessments: []` requires none; listed ids must belong to the course;
a listed assessment later deactivated/deleted no longer gates; `min_score` uses the best graded attempt.

**A changed rule applies to new completions only.** A completion under a rule is recorded
(`course_completions.by_rule`) and honoured by every completion reader. Before a rule changes, every
learner complete under the current definition is recorded, so a rule change (including removing it)
never revokes a completion; a learner who meets a loosened rule completes at their next lesson or
assessment.

Readers that honour rules: `CertificatesService.evaluate` (certificate, skills), `courseCompleteSql`
(journey gate/progress, overdue lock), journeys repository, leaderboard point events (points + course
counts), learner course status (My Courses, Home, My Progress, course page).

### Exactly-once side effects
`CertificatesService.autoIssue` (called by every completion seam) records the completion with
`INSERT ... ON CONFLICT` and sends "Course completed" only for the inserting call (and never to a
learner who already held a certificate). With `certificate_enabled = false` no certificate is issued
but the notification still fires once. Points are derived and counted once per course.

## 6. Acceptance criteria
1. Create returns `course.public_id`; GET by number and by uuid include it.
2. certificate_enabled / learning_objectives round-trip; a course with the certificate off completes without one.
3. A text lesson can be created, edited, published and completed; scripts and handlers are stripped.
4. Existing lessons behave as before; a 90% video completes only at 90% watched.
5. With an 80%-of-lessons rule a learner completes at 80%; certificate, notification and points fire once.

Tests: `test/course-management.e2e-spec.ts`; units in `src/common/{lesson-html,lesson-completion,completion-rule}.spec.ts`.

## 7. Completion never depends on a certificate (owner 2026-12-11, agent F)
"With the certificate off, that should not block the course completion."

**One definition** (`src/modules/journeys/course-complete.sql.ts`): a learner has completed a course when
a `course_completions` row exists for them (any row, `by_rule` or not; never revoked by a lesson added, a
rule change or a certificate switched off), or the course has no rule and they meet the default rule now.
Fragments: `courseCompleteSql` (boolean), `courseCompletedAtSql` (date or NULL), `courseCompletionsSql`
(set of user/course/completed_at for bulk counts). `CertificatesService.evaluate` treats any recorded row
as complete.

**Writers of course_completions:** `autoIssue` (every seam, now also for session trainings and external
certifications, which still mint nothing), `issueManually` (a certificate attests a completion), the
rule-change snapshot, and the 0115 backfill.

**Readers switched to the definition:** admin dashboard (totalCompleted, learner status, completion rate,
department completion, overdue count), learning-hours weekly completions, export (per-course status),
Analytics completions series, Course Completion / Individual / Comparison reports (status, Completed on,
counts), Action required (completed courses excluded), users employees list + directory status/filter
(`completed` = every assigned course completed) + learner detail (`coursesCompleted`, per-course
`is_complete`), admin course library (completed / in-progress enrolments), badges (completed courses,
completed before due), leaderboard points ledger (any recorded completion pays, dated then) and
Quick Learner `courses_month` (courses completed this month, not touched), learner My Courses / Home /
My Progress / course page / reward cards (`course_completed_at`), manager team view, due-date reminders
(not nagged once complete), course feedback owed, AI insights (via the learner and admin readers),
progress-range (via My Courses `completedAt`), journeys and the overdue lock (shared fragment), my-data
export (`learning.course_completions`, `counts.course_completions`).

**Still on certificates (certificate things only):** certificate lists, codes, downloads, verification,
"Certificates issued" (dashboard, Analytics series, Comparison metric, progress-range tile, learner
certificates count), the card's certificate button, search, community certificate posts, my-data
certificates.

**Manual issue** on a course with `certificate_enabled = false`: 409 `{ code: 'CERTIFICATE_DISABLED',
message }`. Session certificates are not issued for such a training either.

**0115 backfill** (runs once, guarded by `course_completion_backfills`): records everyone who meets the
course's current definition (default or rule, dated last lesson / first pass, the date the points ledger
already used), then every unrevoked course certificate (dated `issued_at`). ON CONFLICT DO NOTHING; an
existing row keeps its date. A revoked certificate adds nothing (no reader counted it).

Tests: `test/completion-truth.e2e-spec.ts`, certificates.service.spec.ts.

## Known limits
- The platform board's "completions" (organizations/platform-analytics) are lesson-completion rows, not
  course completions; renaming it is an API change left for the UI owner.
- The leaderboard's `completionPct` is a lesson ratio (shown as completion); left as is.
- A course with a rule completes in readers only when recorded (at the learner's next lesson/assessment);
  a structural change (lesson deactivated) that makes a rule met records nothing until then.
- `lesson_views` is not in the my-data export.
