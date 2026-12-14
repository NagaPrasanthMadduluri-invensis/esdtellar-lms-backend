### 10.93 (v2) Learning history import (0128, 2026-12-14)

Owner request 2026-12-14: bring a company's old LMS records in from the CSV or Excel export.
Contract: `HISTORY-IMPORT-CONTRACT.md` (decisions D1 to D9, API 1 to 8). Module
`modules/history-import`; branch `history-import`.

This section is written for v2's `docs/SERVER-BACKEND-STRUCTURE.md`, not for the server's own
`BACKEND_STRUCTURE.md`, which the owner asked to leave alone (v2 keeps the record). The glossary
entries for `CONTEXT.md` are at the end; `CONTEXT.md` lives in the outer repository and was not
edited from this worktree.

- **One row = one External completion.** Each accepted row is written into `external_completions`
  with `source = 'import'`, through the SAME companion-course SQL as xAPI receive (§10.73), now a
  shared builder `companionCourseSql` in `xapi.repository.ts`. So the companion course carries
  `xapi_completion_id`, and every list that leaves out xAPI companions leaves these out too
  (catalogue, course library, learner course list, reminders, surveys, skills, AI insights, search,
  paths). Learning hours, Analytics and reports read `user_lesson_completions` and count them on the
  original day. A day is stored at noon India time (`indiaWallClockSql`), so it is that day in every
  zone.
- **Schema (0128).** `external_completions.connection_id` is now NULLABLE; a CHECK keeps
  `source = 'xapi'` rows tied to a connection. New `import_batch_id` (the batch that CREATED the
  row; Undo deletes by it, an update never changes it), `certificate_number`, `certificate_expiry`.
  Imported rows are unique on `(organization_id, user_id, activity_id) WHERE source = 'import'`;
  xAPI rows keep their table constraint `(organization_id, user_id, connection_id, activity_id)`.
  For an import `activity_id` is the D4 key, `import:<sha256(provider + title), 32 hex>:<day>`, with
  provider and title compared case- and spacing-insensitively.
  New `history_import_batches` (the audit trail; no personal data) and `history_import_rows`
  (the staged rows, with the matched person, outcome and the cells as typed).
- **D1 no side effects.** The SQL path never calls `autoIssue` (no certificate), queues no email or
  notification and creates no account. Points: `pointEventsSql` leaves out a companion whose
  completion has `source = 'import'` (`NOT_IMPORTED_HISTORY`), in both the derived and the recorded
  completion branches, so no `course_completed` and no `finished_early`. xAPI completions still pay
  `course_completed` (owner decision X2). Badges: `BadgesRepository.getStats` leaves them out too,
  so a later badge check cannot award (and announce) a badge for history.
- **Preview (dry run), in the request.** Up to 20 MB and 50,000 rows. The file is read in memory
  (multer memory storage) and never stored (D8). `.xlsx` is recognised by its zip signature and its
  first sheet read with raw values (a date cell is its serial number, never Excel's US display
  text). CSV goes through the HR import's parser, now `parseCsvTable(text, maxRows)` in
  `hr-file.ts`. Columns are found by header aliases (contract table, plus a few common ones) or the
  admin's `mapping`. People are loaded in two queries (emails, employee ids), existing imported
  completions in one, and the planned rows are inserted 1,000 per statement.
- **Matching (D2).** Email first (case-insensitive), then `users.employee_id` (case-insensitive)
  when the email is absent OR matches nobody, so a person whose address changed is still found.
  Active and deactivated people match; an anonymised one never does. An employee id held by two
  people is an error, never a guess.
- **Outcomes (D4).** `ready`; `update` when the same person + key is already imported and this
  row's score is higher (best kept, first date kept); `duplicate` when it is already imported with
  the same or a better score, or when the same person + key appears again in the file (the best
  score goes ahead, ties to the first row); `unmatched`; `skipped` for failed / incomplete / in
  progress (and synonyms) rows; `error` for anything that cannot be read (the first problem is the
  reason). Row numbers are the file's line numbers with the header as line 1 (blank lines skipped).
- **Values (D7).** Dates: YYYY-MM-DD (also / and .), DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, MM/DD/YYYY
  when unambiguous or chosen, "4 Mar 2025", "04-Mar-2025", "March 4, 2025", Excel serial numbers,
  ISO date-times (an instant with a zone is read on its India day), a trailing time ignored. An
  ambiguous pair follows `date_format`; `YMD` reads an ambiguous pair day first (a year-first date
  is never ambiguous). Future and pre-1990 dates are errors. Hours: decimal, comma decimal, H:MM,
  H:MM:SS, "1.5 h", "90 min"; 0 to 1000. Score: "%" stripped, comma decimal; 0 to 100; a column
  whose every score is at most 1 is scaled x100.
- **Commit = a pg-boss job (D3).** `POST :id/commit` moves `previewed -> importing` in one guarded
  UPDATE (a double click commits once) and sends `history-import` `{ batchId, action: 'import' }`
  (stately, singletonKey `import:<id>`, 3 retries, 60-minute expiry). The API sends through its own
  small pg-boss client (the `TutorIngestQueue` pattern); the worker consumes one job at a time.
  Each row is ONE transaction: claim the staged row (`UPDATE ... SET done = true WHERE NOT done`),
  upsert the completion, build the companion course when new, record `created | updated |
  unchanged` on the row. A crash rolls back that row only; a rerun starts at the first row not
  done, and two runs at once cannot write a row twice. A row that throws is marked `failed` (its
  id and the error class are logged, never a cell). Every 250 rows the heartbeat and progress are
  saved. `history-import-housekeeping` (every 10 minutes, worker) resends a run whose heartbeat is
  over 15 minutes old; after 5 runs the batch is `failed`.
- **When it finishes.** `imported`, `undo_until = now + 30 days`, result counts from the rows.
  The staged rows that were imported (or duplicates) are deleted; problem rows stay so the error
  report still works, until the batch's 7 days are up (see "Differences from the contract").
  Activity Log `history_import.committed`, counts only.
- **Undo (D5).** `imported -> undoing` inside the window, job `{ action: 'undo' }` deletes
  `external_completions WHERE import_batch_id = <batch>` 500 at a time; the companion course
  cascades (`courses.xapi_completion_id ON DELETE CASCADE`) and with it the module, lesson,
  assignment and lesson completion. A completion the batch only updated keeps its new score.
  Activity Log `history_import.undone`, counts only.
- **D8 retention.** Housekeeping marks previews past 7 days `expired` and deletes every staged row
  of a batch past its 7 days (a finished import's problem rows too), whatever
  `RETENTION_ENABLED` says: this is a product rule, not part of the retention sweep. A preview past
  expiry reads as `expired` at once, before the sweep. Batch rows stay.
- **D9 error report.** `GET :id/errors.csv`: unmatched, error and skipped rows with the cells as
  the file had them (our columns only, never the rest of the row) and the reason; UTF-8 with BOM;
  cells starting with `= + - @`, tab or CR are prefixed with `'`.
- **Erasure.** `RetentionRepository.anonymizeUser` keeps the person's External completions (xAPI
  and imported) against the anonymised account, as course results are kept, and now clears their
  `certificate_number`; deletes staged import rows naming them (by user or email); and replaces
  their email in `xapi_statements.actor_email` with the dummy (that copy was previously left until
  the 365-day purge). `purgeOrganization` deletes the organization's staged rows.
- **Errors.** `HttpExceptionFilter` passes `missing` and `headers` (string lists, capped) on a 400
  whose code starts with `IMPORT_`, and nothing else new.
- **Learner.** `GET /api/learner/external-completions` gains `source` (`xapi | import`),
  `certificate_number`, `certificate_expiry`.
- **Tests.** Unit: `history-file`, `history-parse`, `history-plan`, `history-csv`,
  `history-import.service` specs; the filter spec. E2E `test/history-import.e2e-spec.ts`: preview,
  rows, errors.csv, bad files and mapping, xlsx, 404 across organisations, 403 without the
  permission, commit through the job, Learning hours and the Analytics breakdown on the original
  months, no Points / badge / certificate / notification / email, re-import creates nothing, a
  better score updates, crash resume, discard, expiry, undo (only what a batch created), erasure.

#### API (all `/api/admin/history-imports`, `manage_integrations`, organisation from the session)

As in the contract. Batch object:

```
{ id, source_name, file_name, status, created_at, expires_at, default_hours, date_format,
  counts: { rows, ready, updates, duplicates, unmatched, skipped, errors },
  columns: { detected: { <key>: <header> }, unmapped: [...], headers: [...] },
  progress: { done, total },
  result: { created, updated, unchanged, failed, undone } | null,   // set once the import finished
  created_by_name, committed_by_name,   // the admins who checked / imported it, joined from users
  committed_at, finished_at, undo_until /* only while status = imported */, undone_at, error }
```

Preview adds `sample` (50 rows, problems first). Row: `{ row, email, employee_id, name, course,
completed_on, hours, score, provider, outcome, reason }`. Status: `previewed | importing | imported | failed |
discarded | undoing | undone | expired`.

#### Differences from the contract (and why)

1. **Problem rows outlive the commit.** D8 says staged rows are deleted when the batch is
   committed. Deleting them all would leave `errors.csv` empty right after the import, which is
   when the admin wants it. So on finish the imported and duplicate rows are deleted, and the
   unmatched / error / skipped rows stay until the batch's 7 days are up, then housekeeping
   deletes them. After an import, `GET :id/rows` therefore lists only problem rows.
2. **Extra fields.** `result.unchanged` (a row whose completion already had an equal or better
   score by the time it ran), `result.undone`, and `default_hours`, `date_format`,
   `committed_at`, `finished_at`, `undone_at`, `error` on the batch. Nothing in the contract was
   renamed or removed.
3. **Employee id also when the email matches nobody** (contract: when email is absent). A leaver
   whose address changed is still found; an email that matches always wins.
4. **`date_format = YMD`** has no effect on a day/month pair like 03/04/2025 (read day first, the
   India default), because a year-first date is never ambiguous.
5. **An unknown status value** ("pending review") is an error, not imported: guessing would import
   things that were never completed.
6. **Limits the contract did not set:** provider at most 120 characters, certificate number at most
   100; `IMPORT_MISSING_COLUMNS` is also the answer when `mapping` names a header the file lacks.
   `missing` uses our keys, and `email` there means "email or employee id".
7. **`.xls`** (old binary Excel) is refused with `IMPORT_FILE_INVALID` and a sentence asking for
   .xlsx or CSV.
8. **A `failed` batch cannot be undone** (contract: undo is for `imported`). The rows it did write
   stay; this needs a decision if it ever happens in practice.
9. **Badges are excluded as well as Points**, so a later badge check cannot announce one for
   history.

#### Open points

- **Decided (lead, 2026-12-14, following D1): history is hours, never a learning day.** Imported
  completions count in learning hours, Analytics and reports on their original dates, but NOT as
  learning days, streak days or weekly-goal progress, so they can never lift a streak or trigger a
  streak or goal notification. `learningDaysSql` (Home streak, learned today, streak milestones and
  badges, the leaderboard streak) leaves out lesson completions of a companion course whose
  completion has `source = 'import'` (`notImportedLessonSql`); the weekly goal reads
  `learnerHoursByPeriod(..., { excludeImported: true })` (minutes this week and the weekly
  streak); My progress by date range keeps imported minutes in `learningMinutes` but leaves them
  out of `daysLearned`, `longestInRange` and `weeksMet` (`WindowMinutes.imported`). xAPI
  completions keep their behaviour. Analytics' `active_days` in the breakdown is unchanged
  (Analytics counts history "as now"). Tests: `learning-days.sql.spec.ts`,
  `learning-hours.service.spec.ts`, and the e2e "imported history is hours, never a learning day".
- Batch responses now carry `created_by_name` and `committed_by_name` (admins only), and rows
  `employee_id`, for the v2 screens.
- Measured on the e2e database (local Docker Postgres), 50,000 rows for 20 people: preview 12.8 s
  (in the request; owner 2026-12-14: organisations have 500 to 1,000 learners, so a real file is
  a few thousand rows, about a second), import job 7.6 minutes (about 110 rows a second, well inside the 60-minute job
  expiry), undo 82 s. Not measured on production hardware. The preview of a 50,000-row file is a
  long request; if the proxy timeout is under ~30 s it needs raising or the preview moving to a job.

#### Glossary entries for CONTEXT.md (to paste beside "External completion")

**History import**: An Admin with `manage_integrations` uploads the CSV or Excel export of a
company's old LMS so its learning records count in Spectra LMS (0128).
- **Two steps:** a preview reads and checks every row and names the person each belongs to,
  writing nothing; the import then runs in the background and can be undone for 30 days.
- **What a row becomes:** an External completion with the original date, hours and score,
  labelled "Imported from <provider>". It counts in Learning hours, Analytics and reports on its
  original day.
- **What it never does:** create an account, mark a Spectra course complete, issue a Certificate,
  pay Points or a badge, send an email or notification.
- **Matching:** by email, else employee id; deactivated people included, never a new person.
- **Twice is once:** the same person, provider, course and day is imported once; a later row with
  a better score raises the score.
- **The file:** never kept; the checked rows are deleted within 7 days. The import's summary
  (counts, who, when) stays as the record.

*Avoid: migration, bulk upload, backfill*

And in **External completion**, the first line becomes: "Learning finished outside Spectra LMS and
sent in by an xAPI connection or brought in by a History import ..."; its "What it counts for"
bullet gains: "An imported one earns no Points."
