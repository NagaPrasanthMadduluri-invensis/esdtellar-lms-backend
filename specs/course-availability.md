# Spec: Course availability (window, approval, seat limit)

Brief item 4 (`spectra-lms-v2-ui/docs/briefs/2026-12-11-course-management-backend.md`).
Migration `0112_course_availability.sql`. Rules in `src/common/course-availability.ts`.

## 1. Goal

L&D can say **when** a course can be joined (an enrolment window), **who decides** (a catalogue
enrolment needs approval) and **how many** (a seat limit). Admin-configured on the course; enforced on
every path that creates an enrolment; visible to learners in the Course Catalogue.

## 2. Scope

**In scope:** the four course fields; enforcement on self-enrol, single assign, bulk assign, request
approval and learning-path assign; 409 refusals with a code; enrolment requests (list / approve /
reject) with notifications; catalogue hiding and state.

**Out of scope:** the v2 UI (fields stay behind `SHOW_PREVIEW_FEATURES`; the notification tone mirror is
not changed); a learner "withdraw my request" route; an announcement on the day a window opens (no
scheduler); waitlists for courses.

## 3. Data model (0112)

| Column / table | Type | Meaning |
|---|---|---|
| `courses.available_from` | `date` NULL | First India day a learner may enrol (inclusive). NULL = no start. |
| `courses.available_until` | `date` NULL | Last India day a learner may enrol (inclusive). NULL = no end. CHECK `until >= from`. |
| `courses.enrolment_requires_approval` | `integer` 0/1, default 0 | A catalogue enrolment becomes a pending request. |
| `courses.seat_limit` | `integer` NULL, CHECK >= 1 | NULL = no limit. |
| `course_enrolment_requests` | table | `id, organization_id (learner's org), course_id, user_id, status ('pending'\|'approved'\|'rejected'), requested_at, decided_at, decided_by, decision_reason`. Partial unique index: one `pending` per org/user/course. Course or user delete cascades. |

Additive; existing courses read as open, no approval, no limit (today's behaviour).

A **separate request table, not a pending state on `user_course_assignments`**: every reader of
assignments (My Courses, progress, reports, hours, leaderboard, certificates, overdue lock, journeys)
treats a row as "enrolled". A pending flag there would need every one of them to filter it, and the first
to forget would count a learner who is not enrolled.

## 4. Rules

### Window
- India calendar days, both ends inclusive (`localDay()` / `indiaTodaySql()`).
- Governs **enrolment only**. Somebody who already holds the course keeps it after the window closes, and an
  admin can still re-assign them (e.g. to move the due date).
- Outside the window: 409 `not_open_yet` / `closed`, and the catalogue hides the course.

### Seats
- Counted **per tenant** over every `user_course_assignments` row of the course in the org. Assignments are
  activity, so a shared platform course has one limit per org (the same scoping as `enrolled_count`).
- **Completed learners keep their seats** (plan decision). Pending requests hold no seat; a seat is taken on
  approval.
- A learner who already holds the course needs no new seat.
- Lowering the limit below the current count removes nobody; it only stops new enrolments.
- All or nothing: a bulk / path assign whose NEW learners do not fit writes nothing.
- Race-safe: every seat-taking write runs in a transaction under
  `pg_advisory_xact_lock(1120, course_id)` (`SEAT_LOCK_NAMESPACE`), count then insert.

### Approval
- Applies to **catalogue enrolment** (self-enrol). The learner's `POST .../enrol` creates a pending
  request (idempotent; a repeat returns the same request). A full course takes no new requests (409 `full`).
  After a rejection the learner may ask again (a new row).
- **Admin assign of an approval-required course: the assignment is itself the approval.** It is never held
  pending. Single, bulk and learning-path assign all enrol directly, and settle any pending request of those
  learners as `approved` (decided_by = the admin). The window and seat limit still apply to the admin.
- Approve = an enrolment: window and seat limit apply (409, and the request stays pending so it can be
  approved once there is room or the window is moved). The new assignment's `assigned_by` is the
  **learner** (it was their catalogue choice, so it reads as a self-enrolment everywhere) and the request
  records who approved it. No due date unless the approver sends one.
- A decided request cannot be decided again: 409 `{ code: 'already_decided' }`.

### Paths that create enrolments
| Path | Enforced |
|---|---|
| `POST /learner/catalogue/courses/:courseId/enrol` | window, approval, seats |
| `POST /admin/courses/:courseId/assignments` | window (new learner only), seats |
| `POST /admin/courses/:courseId/assignments/bulk` | window (if any learner is new), seats |
| `POST /admin/courses/:courseId/enrolment-requests/:id/approve` | window, seats |
| `POST /admin/journeys/:id/assign` | window and seats of every member course, for learners new to it; the whole path is refused (409, message names the course) and nothing is written |
| Session roster (`sessions.repository` companion training) | not applicable: a session training cannot carry availability (the course editor refuses session trainings); the session's own capacity / waitlist governs |
| External certification / xAPI companion courses | not applicable: one learner's record, never editable or assignable |

## 5. API contract

### Course fields (existing endpoints)
`POST /api/admin/courses`, `PUT /api/admin/courses/:id`: `available_from`, `available_until`
(`YYYY-MM-DD` or null), `enrolment_requires_approval` (bool), `seat_limit` (int 1..100000 or null).
Omitted on PUT keeps the stored value; null clears. 422 for `until < from`; 400 for a bad date or limit.

`GET /api/admin/courses/:id` adds `availability` (`open | not_open_yet | closed`), `seats_taken`,
`seats_left` (null = no limit), `pending_requests_count`. The list `GET /api/admin/courses` carries the four
fields and `pending_requests_count`.

### Refusal
409 `{ "message": "<readable>", "code": "not_open_yet" | "closed" | "full" }`, e.g.
`"Excel basics" opens for enrolment on 5 Jan 2027.` / `Enrolment for "Excel basics" closed on 1 Dec 2026.` /
`"Excel basics" is full: all 20 seats are taken.` / `"Excel basics" has 2 seats left, not enough for 5 more learners.`
A path assign prefixes `This learning path cannot be assigned: `.

### Learner
`POST /api/learner/catalogue/courses/:courseId/enrol` on an approval-required course →
200 `{ enrolled: false, already: bool, course_id, request: { id, status: 'pending' } }`.
Other courses unchanged (`{ enrolled: true, already, course_id }`).

`GET /api/learner/catalogue` course rows add: `available_from`, `available_until`,
`enrolment_requires_approval`, `seat_limit`, `seats_left` (null = no limit), `is_full`,
`request_status` (`pending | approved | rejected | null`, this learner's latest), and
`enrol_action`: `enrolled | requested | full | request | enrol` (the button to show:
"In my learning" / "Requested" / "Full" / "Request access" / "Add to my learning").

### Admin enrolment requests (`@Roles('admin')`, `@Permissions('assign_learning')`, `:courseId` number or uuid)
| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/admin/courses/:courseId/enrolment-requests?status=pending\|approved\|rejected\|all` (default `pending`) | – | `{ course: { id, public_id, name, enrolment_requires_approval, availability, seat_limit, seats_taken, seats_left }, requests: [{ id, course_id, status, requested_at, decided_at, reason, user: { id, first_name, last_name, email, department }, decided_by: { id, name } \| null }] }` (pending first, newest first, max 500) |
| POST | `/api/admin/courses/:courseId/enrolment-requests/:requestId/approve` | `{ due_date?: 'YYYY-MM-DD' }` | 200 `{ request: { id, status: 'approved' }, enrolled: true }`; 409 window/full/already_decided; 404 other org / other course |
| POST | `/api/admin/courses/:courseId/enrolment-requests/:requestId/reject` | `{ reason?: string (max 500) }` | 200 `{ request: { id, status: 'rejected' } }`; 409 already_decided |

### Notifications (catalogue `src/common/notifications.ts`)
| Type | To | Email | When |
|---|---|---|---|
| `course_access_requested` | admins holding `assign_learning` | transactional | a learner asks; link `/admin/courses/<uuid>` |
| `course_access_approved` | the learner | transactional | approved; link `/my-courses` |
| `course_access_rejected` | the learner | transactional | rejected (reason in body and facts); link `/catalogue` |

Activity log: `course_access_requested`, `course_access_approved`, `course_access_rejected`.
The "open to join" announcement fires only when the course is also inside its window, and says
"Request access" for an approval-required course.

**v2 UI note:** `lib/notification-tones.js` (`POPUP_TONE`) mirrors notification types for popup tone; the
three new types are not in it (they fall back to its default). Not changed here.

## 6. Acceptance criteria
1. An out-of-window enrolment (self, single, bulk, approve, path) is refused 409 `not_open_yet` / `closed`;
   the catalogue hides the course; a learner who holds it keeps it.
2. An over-limit enrolment is refused 409 `full` and writes nothing; completed learners keep their seats;
   two racing enrolments for the last seat give exactly one.
3. An approval-required course turns a catalogue enrolment into a pending request; an admin lists, approves
   (enrolled, learner notified) or rejects it (learner notified, may ask again); approvers are notified.
4. An admin assign of an approval-required course enrols directly and settles a waiting request.
5. The four fields round-trip; omitted keeps; null clears.

Tests: `test/course-availability.e2e-spec.ts`; units in `src/common/course-availability.spec.ts` and
`src/modules/courses/courses.service.spec.ts`.

## Known limits
- No announcement when a future window opens (nothing runs on that day); the course simply appears in the
  catalogue.
- No learner route to withdraw a pending request.
- Pending requests are not in the my-data export and are not swept by retention beyond user/course delete
  cascades.
- A request left pending when approval is switched off stays pending until an admin decides it or the
  learner gets the course by any route (every assignment, including their own self-enrolment, settles it
  as approved).
