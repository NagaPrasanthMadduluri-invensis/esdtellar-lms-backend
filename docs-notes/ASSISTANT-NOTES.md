# Admin AI learning assistant: server notes

Design: v2 `docs/ai-tutor/06-admin-assistant.md` (A-D1..A-D6 approved). Branch `ai-assistant`.
Code: `src/modules/ai-assistant/`. Migration `0126_ai_assistant.sql`.

## Switch

- `organizations.ai_assistant_enabled` (integer, default 0 = off).
- Read: `GET /api/admin/organization` → `organization.ai_assistant_enabled` (boolean).
- Write: `PATCH /api/admin/organization` `{ "ai_assistant_enabled": true | false }` (same permission as the other org switches).
- The server AI must also be on (`AI_ENABLED` + key). The assistant is off during a support (impersonation) session.

## API

All three routes: `@Roles('admin')`; identity, org and permissions come from the session only.
From another portal, the caller needs one of `view_dashboard`, `view_reports`, `manage_courses`, `upload_content`.
Inside the admin portal a role with none of them gets `403 ASSISTANT_NO_ACCESS`.

### POST /api/admin/ai/assistant/messages → 200

Request (unknown fields are stripped):

```json
{
  "conversation_id": "uuid, optional (omit to start a new conversation)",
  "message": "1-1500 characters (trimmed, control characters removed)",
  "context": {
    "course_id": "course id or public id, optional (Ask about this on a course page)",
    "report": { "scope": "group|comparison|individual|analytics", "window": "month|quarter|year|all|custom|weekly|monthly|quarterly|yearly",
                "from": "YYYY-MM-DD", "to": "YYYY-MM-DD", "departments": ["..."], "locations": ["..."], "levels": ["..."],
                "metrics": ["completion|hours|assessment|attendance|trainer|enrolments|score|certificates"],
                "group_by": "department|location|job_level|job_role" }
  }
}
```

`context.course_id` that is not the admin's org's (or a platform) course is ignored silently.
`context.report` (Ask about this on Reports / Analytics) carries filter values only, every field optional: a value outside
the lists above, more than 20 names or a name over 120 characters is a 400; unknown keys (a user id, a person's name) are
stripped. The planner gets one server-written `<context>` line, and department / location / level names survive only when
they are on the org's own lists, so no person or id ever reaches the model. The question wins when it names other filters.

Response:

```json
{
  "conversation_id": "uuid",
  "message_id": "uuid",
  "kind": "answer | refused_hr | unsupported | no_access",
  "answer_markdown": "plain Markdown: paragraphs, - bullets, **bold**. No links, images or HTML (stripped).",
  "blocks": [ Block ],
  "suggestions": [ Suggestion ],
  "followups": ["up to 3 short questions"],
  "sources": [{ "tool": "group_report", "period": "This year (2026) | null" }],
  "notes": ["plain sentences: small groups hidden, unknown names, tools your role can't open, ..."],
  "usage": { "questions_left_today": 29 }
}
```

`kind`:
- `answer`: tools ran; `blocks` hold the figures.
- `refused_hr`: a people decision (fire, promote, pay, appraisal, rank worst, who will leave, health/family/religion/age). Fixed text, no blocks, no model call, no allowance used. May carry an `open_report` suggestion.
- `unsupported`: the data can't answer; the text lists what it can show; `followups` hold example questions.
- `no_access`: every tool the question needed is outside the role; the text names the page(s) the role can't open.

### GET /api/admin/ai/assistant/conversations/:id → 200

Own conversations only (another admin, or another org, gets 404).

```json
{
  "conversation_id": "uuid",
  "messages": [
    { "id": "uuid", "role": "admin", "text": "the question as stored (emails and phone numbers redacted)", "created_at": "..." },
    { "id": "uuid", "role": "assistant", "kind": "answer", "answer_markdown": "...", "blocks": [], "suggestions": [],
      "followups": [], "sources": [], "notes": [], "created_at": "..." }
  ]
}
```

### DELETE /api/admin/ai/assistant/conversations/:id → 200 `{ "deleted": true }` (404 when not yours)

Conversations are purged 30 days after the last message (retention category `ai_assistant_conversations`,
`ASSISTANT_RETENTION_DAYS`). There is no list endpoint: keep the current `conversation_id` on the client.

### Errors (body `{ message, code? }`)

| Status | code | When |
|---|---|---|
| 400 | (validation) | empty / over 1500 characters, bad `conversation_id` |
| 403 | `ASSISTANT_DISABLED` | org switch off, server AI off, or support session |
| 403 | `ASSISTANT_NO_ACCESS` | role has none of view_dashboard, view_reports, manage_courses, upload_content |
| 403 | (none) | other-portal caller without one of those permissions |
| 404 | (none) | conversation not found / not yours |
| 429 | `ASSISTANT_LIMIT_REACHED` | 30 questions today (`resets_at`: next India midnight, ISO) or the org's monthly AI token budget (no `resets_at`) |
| 429 | (none) | more than 10 questions a minute (`Retry-After` header) |
| 503 | `ASSISTANT_UPSTREAM` | no model answered the plan; the question is not counted |

If the second model call (writing) fails, the reply is still 200 with `answer_markdown` = "Here are the figures from your reports." and the blocks.

## Blocks

Every block:

```ts
{
  id: "b1",                       // unique within the reply
  type: "kpi" | "table" | "chart",
  title: string,
  source: { tool: ToolName, period: string | null },   // period null = current snapshot
  note?: string | null,           // e.g. "1 department with fewer than 5 people is not shown, ..."
  export?: { method: "POST" | "GET", path: string, body?: object } | null
}
```

`export`: call that existing route with `body` as JSON to download the same report as .xlsx (same filters).
Present on group, comparison, individual report blocks, and the org overview department table (only with `view_reports`).
Routes: `POST /api/admin/reports/group/export`, `POST /api/admin/reports/individual/export`,
`POST /api/admin/reports/comparison/export`, `GET /api/admin/export`.

`kpi`:

```ts
{ type: "kpi", items: [{ label: string, value: string | number,
    previous?: string | number | null,             // group report with "compare to previous period"
    status?: "good" | "needs_a_look" | "fix_first", // course quality areas only
    detail?: string }] }                            // course quality evidence
```

A course-quality area that could not be judged has `value: "Not checked"` and no `status`.
Show status as text + icon + colour: Good / Needs a look / Fix first.

`table`:

```ts
{ type: "table", columns: string[], rows: (string | number | null)[][],
  row_links?: ({ lesson_id: string /* lesson public id */, course_id: string /* course public id */ } | null)[] }
```

`row_links` (course quality "Top fixes" and "Questions to review") is aligned with `rows`: open that lesson in the course builder.

`chart`:

```ts
{ type: "chart", chart: "bar" | "line", labels: string[], series: [{ name: string, data: number[] }], unit: "%" | "h" | "" }
```

Blocks the tools produce (titles are stable):

| Tool | Blocks |
|---|---|
| org_overview | kpi "Organisation at a glance"; table "Completion by department"; chart "Completion rate by department"; table "Courses that may need attention" |
| group_report | per report: kpi "<Report>: <audience>", table "<Report> by <breakdown>" (with group_by), chart (completion, assessment); several audiences: table "<Report> by group" |
| comparison_report | table "Comparison by <dimension>"; one bar chart per metric. `by: course` returns the course_metrics blocks |
| course_list | `all`: table "Courses" (Course, Lessons, Mandatory). Named courses (up to 3): table "Lessons in <course>" (#, Lesson, Type, Minutes) with `row_links`. No learner data |
| mandatory_progress | table "Mandatory courses by <group>" (group, People, Assigned, Completed, Completion rate, Overdue; last row Everyone); table "Mandatory courses" (Course, People, Completion rate, Overdue). As of today |
| course_metrics | table "Course metrics" (Course, Enrolled, Completion, Median days, Overdue, First-attempt pass, Rating); chart "Completion rate by course" |
| individual_report | kpi "Learning report: <name>"; table "Courses: <name>" |
| course_content_check | kpi "Course quality: <course>" (Outcomes, Assessments, Content); table "Top fixes" (Fix, Priority, Lesson) with row_links; table "Questions to review" (Question, Issue, Answers); table "What we couldn't check" (Check, Why) |
| engagement_patterns | kpi "Learning habits"; charts "Lesson completions by weekday", "Lesson completions by time of day", "Learning hours by month" (line) |
| motivation_playbook | table "Practices that help" (Practice, How) |

The model picks which blocks to show (at most 6); if it picks none, the first 4 are shown.

## Suggestions (nothing is ever sent, A9)

```ts
{ kind: "reminder" | "announcement" | "recognition" | "assign" | "open_report" | "open_course" | "open_analytics",
  label: string,
  draft: string | null,           // text to review and send on that screen; null for plain navigation
  action: { screen: string, params: Record<string, string> } }
```

| kind | screen | params | shown when |
|---|---|---|---|
| reminder | `/admin/dashboard` | `{ panel: "action-required" }` | view_dashboard |
| announcement | `/admin/community` | `{ compose: "discussion" }` | moderate_community and community on |
| recognition | `/admin/community` | `{ compose: "discussion", kind: "recognition" }` | moderate_community and community on; else `/admin/leaderboard` `{}` with view_reports and leaderboard on |
| assign | `/admin/assign-learning` | `{ course: "<course public id>" }` | assign_learning |
| open_course | `/admin/courses/<course public id>` | `{}` | manage_courses, upload_content, build_assessments or manage_assessments |
| open_report | `/admin/reports` | `{}` | view_reports |
| open_analytics | `/admin/analytics` | `{ dept?, course?, tab?: "courses" }` | view_reports |

v2 today: `/admin/assign-learning` reads `?course=` and `/admin/analytics` reads `?course=`/`?tab=`/`?dept=`.
`/admin/dashboard`, `/admin/community` and `/admin/leaderboard` read no query params yet: to prefill, the UI
can pass `draft` through client state and use `panel` / `compose` / `kind` to open the right panel or dialog.
A question with "send / remind / announce / post" always gets at least one reminder or announcement button.
An announcement draft that names a person is dropped. Drafts pass the same number and wording checks as answers.

## How a question runs

1. Checks: switch, support session, role, HR classifier (on the raw text and after names → P-n). A refusal stops here.
2. Allowance: 30 a day per admin (`ASSISTANT_DAILY_MESSAGES`), org monthly token budget shared with the tutor
   (`TUTOR_ORG_MONTHLY_TOKENS`, 0 = none). Burst 10 a minute.
3. Plan (call 1, `assistant_plan`, strict JSON, at most 4 tools). The model sees: today, the question and the last
   6 turns with learner names as P-n and emails/phones redacted, up to 60 courses as C1..Cn (the context course
   first, then title matches, then most enrolled), the P-n tags in the question, and the org's department,
   location and job-level lists. Never a table, an id or SQL.
4. Validate: tool name, permission per tool (A2), period (custom ranges checked like Reports), names matched
   against the org lists (unknown → note), refs only from those issued. Max 4 tools.
5. Run: each tool calls the existing services with the caller's `OrgScope`; every result is checked with
   `assertSameTenant`. Learner names never go to the model; groups under 5 people are hidden; ratings need 3 answers.
6. Write (call 2, `assistant_answer`, strict JSON): answer text, block ids, suggestions, followups; data fenced
   in escaped `<tool_result>` tags.
7. Check: links/images/HTML stripped; each sentence with a number the results can't support (exact, or a simple
   difference, sum, share or percentage change, within rounding) is removed, as is pressure wording (A10);
   P-n restored to names for the admin.

Models (doc 07): `AI_ASSISTANT_MODEL` (default `openai/gpt-6-luna`), fallback `AI_ASSISTANT_FALLBACK_MODEL`
(default `anthropic/claude-haiku-5.5`); reasoning off, no temperature, ZDR provider policy. Ledger feature
`admin_assistant`. Token caps: `ASSISTANT_PLAN_MAX_OUTPUT_TOKENS` 800, `ASSISTANT_WRITE_MAX_OUTPUT_TOKENS` 1600,
`ASSISTANT_FALLBACK_MAX_OUTPUT_TOKENS` 2400, `ASSISTANT_MAX_INPUT_TOKENS` 8000 (tool results trimmed to fit),
`ASSISTANT_TIMEOUT_MS` 45000.

## Tools

| Tool | Permission | Built on |
|---|---|---|
| org_overview | view_dashboard (+ view_reports for inactivity and courses needing attention) | AnalyticsService.dashboard, AdminIntelligenceRepository |
| group_report | view_reports | InsightsService.buildGroup |
| comparison_report | view_reports | InsightsService.buildComparison (by course: course_metrics) |
| course_list | view_reports, manage_courses or upload_content (any) | AssistantRepository.courseCatalogue, courseSummaries, courseLessons |
| mandatory_progress | view_reports | AssistantRepository.courseSummaries, assignmentStatus |
| course_metrics | view_reports | InsightsRepository.assignmentsFiltered, AdminIntelligenceRepository, assistant aggregates |
| individual_report | view_reports | InsightsService.buildIndividual; Activity Log `ai_assistant.person_viewed` |
| course_content_check | manage_courses or upload_content | TutorReadinessService, AssessmentsService, tutor index, assistant aggregates |
| engagement_patterns | view_reports | EngagementService.orgTrend, AnalyticsService.dashboard, AdminIntelligenceRepository, assistant aggregates |
| motivation_playbook | none | fixed text, `assistant-playbook.ts` |

New SQL (`assistant.repository.ts`) only where no service answers: course catalogue for refs, a course's
lessons, per-course rating (≥ 3 answers), first-attempt pass rate, overdue share, lesson completion funnel,
per-question answer counts and unpicked options, question-vs-index term match, indexed tokens per lesson,
completions by weekday and time of day, active weeks out of four. All counts, all `orgScope`d on activity tables.

Course quality thresholds (`assistant-quality.ts`): completion < 30 % fix first, < 60 % look; drop-off ≥ 40 points
fix first, ≥ 20 look; overdue ≥ 50 % fix first, ≥ 25 % look; first-attempt pass < 30 % fix first, < 50 % look;
rating < 3 fix first, < 3.8 look; a question > 95 % correct (too easy) or < 30 % (too hard) with ≥ 5 answers;
options nobody picks with ≥ 10 answers; a question is "not covered" when no indexed chunk holds half its key
terms; unread lessons fix first when over a quarter of the lessons; videos without a captions file; lessons
estimated over 1.5 × stated minutes + 5. Not checked yet (reported as such): links, image alt text, objectives,
outdated dates, reading level.

## Privacy

- The question is not written to the audit log (route-level redaction of `message`).
- Stored: question with emails/phones redacted; answer and blocks with names (the admin's own history).
  Anonymising a user scrubs their name from assistant messages and deletes their own conversations.
- Not yet in "My data" export (the tutor's messages are). Add if the owner wants it.

## Changes 2026-12-13 (second release)

- **Small groups are counted by who was active, not who works there.** Rates, scores and hours need 0 or at least 5
  people behind them (`InsightsService.reportContributors`). Quiet groups are merged into "Smaller groups combined" when
  together they reach 5; if hiding them would still give a small remainder away, the smallest shown group is hidden too.
- group_report with metric completion adds the table "Courses in this report" (Course, Learners, Completion rate).
- `this_quarter` is a period; `quarter` is still the last full quarter (the Reports page's window).
- The filters behind each answer are stored with its sources and given to the planner on the next turn, so "this report"
  means the previous answer. The API's `sources` are unchanged.
- A note printed under a table is no longer repeated in `notes`.
- `GET /api/admin/ai/assistant/conversations` → `{ conversations: [{ id, title, questions, updated_at }] }`: the admin's own
  chats, newest first, at most 50, titled by the first question. Chats expire after 30 days.
- `context.report.window` weekly / monthly / quarterly / yearly (Analytics) is a chart setting, not a period.
- `kind: "small_talk"`: greetings, thanks, "what can you do". A fixed reply from `assistant-small-talk.ts` (no model call, no allowance).
  Such a turn never names a chat in the conversations list.
