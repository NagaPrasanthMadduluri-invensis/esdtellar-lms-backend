# Spec: Duplicate a course, and shared stored files

Brief item 11 (`spectra-lms-v2-ui/docs/briefs/2026-12-11-course-management-backend.md`).
Migration `0113_stored_file_references.sql`. Endpoint in `src/modules/courses/`.

## 1. Goal

An admin copies a course into a new draft in one call, with its full structure and
content, to make a variant without rebuilding it. Copies **share** stored files with their
original (plan decision: reference-count, never copy objects), so every delete of a stored
file first checks that no other row still names it. That rule protects every delete, with
or without duplicates.

## 2. Scope

**In scope:** `POST /api/admin/courses/:courseId/duplicate`; reference checks on every
code path that removes a stored object; 409 on deleting a SCORM/xAPI package still in use;
a finished package completing its lesson in every course the learner holds that embeds it.

**Out of scope:** copying storage objects; copying a course into another organization;
duplicating a single module, lesson or assessment; the v2 UI ("Duplicate" stays hidden in
`course-library-content.jsx` until the frontend follow-up). Course delete still leaves its
lessons' and resources' objects in storage (unchanged; only the thumbnail is removed) — a
later cleanup can use the same reference check.

## 3. Data model

No new tables or columns. 0113 adds partial indexes for the reference checks:
`lessons (video_key | caption_key | document_key)`, `lesson_resources (file_key)`,
`course_resources (file_key)` (each `WHERE ... IS NOT NULL`), and `courses (thumbnail_url)`,
`assessment_questions (image_url)` (each `WHERE ... LIKE '/uploads/course-thumbnails/%'`).
Lessons-by-package is already `idx_lessons_scorm_package` (0007).

The reference count is computed (EXISTS over the referencing columns, across ALL
organizations since storage keys are global), not stored: nothing can drift.

## 4. API contract

| Method | Path | Auth | Request | Response |
|---|---|---|---|---|
| POST | `/api/admin/courses/:courseId/duplicate` | admin + `manage_courses` | `:courseId` int or public UUID; no body | 201 `{ course }`, the same shape as `GET /api/admin/courses/:id` (`public_id`, `availability`, `seats_left`, ...) |

Errors: 404 a course outside the caller's reach (another org's, or unknown); 403 without
`manage_courses` or for a non-admin; 422 (no rows written) for:
- a **platform-owned course** this org cannot edit ("published by the platform
  administrator"). Same rule as editing: an org gets platform content by assignment; its
  files and authoring belong to the platform. A platform admin acting in the platform org
  owns those courses and may duplicate them.
- a **live session's training** (generated from its session; a copy would be a course
  holding a `session` lesson with no session behind it);
- an **external certification's** or an **xAPI completion's** companion course (one
  learner's record, not a library entry).

An archived course may be duplicated; the copy is not archived.

`DELETE /api/admin/scorm/:packageId` now answers 409
`{ code: 'PACKAGE_IN_USE', message: 'This package is used by N lessons. ...' }` while any
lesson (any org, any course, active or not) still uses the package.

### What the copy contains

| Copied | Notes |
|---|---|
| Course | name `Copy of <name>`, `is_active = 0` (draft), `archived_at` null; description, category, tags, thumbnail (same path), is_mandatory, expiry_months, feedback on/template, self_enrol, certificate_enabled, learning_objectives, availability window, approval flag, seat_limit |
| Completion rule | assessment ids remapped to the copied assessments; a requirement whose assessment no longer exists is dropped (it no longer gated the original) |
| Modules | all, in order, with active state |
| Lessons | all (placed and staged, active or not), in order; every column incl. body_html, completion_method / threshold, video/caption/document keys, durations, preview flag, SCORM package id (shared row) |
| Lesson resources, course resources | all, in order; same file keys / URLs |
| Assessments | all, with placement remapped (course / module / lesson / none); a placement whose target no longer exists becomes `none` |
| Questions, options | all, in order; correct answers, explanation, image, ordering `correct_position`, free-text `model_answer` and `max_length` |
| Skill mapping | `course_skills` (skill and level) |

**Never copied:** assignments, enrolment requests, lesson completions, lesson views,
assessment attempts and answers, SCORM tracking, certificates, course completions,
feedback, learning-path membership. New public ids everywhere.

### Transaction and concurrency

One transaction; any failure rolls the whole copy back. The source's course, lessons,
lesson resources and course resources are read `FOR SHARE` first: a concurrent edit or
delete of one of them waits for the copy to commit (and its reference check then sees the
copy); one that committed earlier is simply not copied. One `course_duplicated` Activity Log
row is written after commit (best-effort, like every activity row).

## 5. Stored files: every delete site

All go through `MediaService.discardObject` (R2 keys) or `discardCourseThumbnail` (stored
images), which delete only when no row still names the object, and keep it when the check
itself fails. Each runs AFTER its own row is deleted or repointed.

| Site | Object | Checked against |
|---|---|---|
| `CoursesService.removeLesson` | lesson video, captions, document; its resources' files (now read first, deleted after the rows) | R2 key check |
| `CoursesService.updateLesson` | replaced document key | R2 key check |
| `CoursesService.removeResource` (lesson resource) | file | R2 key check |
| `CourseResourcesService.remove` | course file | R2 key check |
| `MediaService.confirmVideoUpload` / `removeVideo` | previous / removed video | R2 key check |
| `MediaService.uploadCaptions` / `removeCaptions` | previous / removed captions | R2 key check |
| `MediaService.verifyUploadedDocument` / `verifyUploadedVideo` / `confirmVideoUpload` over-limit | the uploaded object | R2 key check (a shared key re-sent after a limit change is kept) |
| `CoursesService.update` / `remove` | replaced / deleted course thumbnail | image check |
| `SessionsService` thumbnail sync / `remove` | training picture | image check |
| `DELETE /api/admin/media/course-thumbnail` | the named image | image check |
| `ScormService.deletePackage` | package files | 409 while any lesson uses the package |
| `ScormService.sweepProvisional`, `scripts/clean-orphan-scorm.mjs` | unclaimed / orphan packages | already required no lesson reference (unchanged) |
| `ScormService.upload` failure cleanup | the just-extracted package | new, unreferenced (unchanged) |
| Retention (`RetentionFilesService`) | avatars, shared message/community files, external certificates | not course content; unchanged |
| xAPI statement stores | raw statements | not course content; unchanged |

R2 key check: `lessons.video_key / caption_key / document_key`, `lesson_resources.file_key`,
`course_resources.file_key`. Image check (`/uploads/course-thumbnails/<uuid>.<ext>`, one
directory for thumbnails, question pictures and text-lesson images): `courses.thumbnail_url`,
`assessment_questions.image_url`, `lessons.body_html` (substring).

### SCORM / xAPI packages are shared rows

A copied lesson keeps the same `scorm_package_id`. Tracking is per learner per package, so
a learner on both courses carries one package state; finishing it marks the lesson complete
in **every** course they hold that embeds it (`ScormRepository.findLinkedLessons`, was
`LIMIT 1`). Deleting a lesson or a course never touches the package.

## 6. Acceptance criteria

1. The copy is a draft named "Copy of ..." with identical structure and content (modules,
   lessons in order with body, completion settings and keys, resources, course files,
   assessments with placement, questions and options incl. ordering and free text, skills,
   course settings) and a rule pointing at its own assessments; no learner activity.
2. Editing the copy (course, lesson, question, module delete) never changes the original.
3. Deleting the copy's lessons, files, thumbnail and the copy itself removes no object the
   original uses; once the last row goes, the object goes.
4. A package used by any lesson cannot be deleted (409); a finished package completes its
   lesson in both courses.
5. A failure part-way leaves nothing behind (no course, module, lesson, resource,
   assessment, question, option, skill row or activity row).
6. 422 for platform courses and session trainings; 404 for another org; 403 without
   `manage_courses`.

Tests: `test/course-duplicate.e2e-spec.ts`; units in `courses.service.spec.ts` (refusals)
and `src/common/completion-rule.spec.ts` (`remapRuleAssessments`).

### 6a. Journeys

- Admin, Course Library → "Duplicate" on a course (frontend follow-up; hidden today) →
  calls the endpoint → opens `/admin/courses/<public_id>` of the copy, a draft.

## 7. Human checkpoints

Migration 0113 (indexes only). Behaviour change: deleting a SCORM/xAPI package that a
lesson uses is now refused (409) instead of silently emptying those lessons.

## Known limits

- The journey gate and overdue lock for a SCORM launch (`courseIdForPackage`) still pick
  one course embedding the package; with the same package in two courses the lock follows
  the first one found.
- Course delete does not remove its lessons' stored objects (unchanged); orphans cost
  storage only.
