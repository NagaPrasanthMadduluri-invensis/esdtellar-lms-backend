# Spec: Course-wide files (course resources)

Brief item 9 (`spectra-lms-v2-ui/docs/briefs/2026-12-11-course-management-backend.md`).
Migration `0110_course_resources.sql`. Module `src/modules/course-resources/`.

## 1. Goal

Supporting files that belong to a whole course (a handbook, a glossary, a
reading list), not to one lesson. The admin adds, lists and removes them on
the course's Files tab; an enrolled learner sees them on the course page and
opens them. Same rules as a lesson's supporting resources (`lesson_resources`,
0006).

## 2. Scope

**In scope:** the `course_resources` table; admin list / add / delete; an
admin link (Files tab, course preview); the learner list on
`GET /learner/courses/:courseId` and on the admin preview; the learner's
per-click link.

**Out of scope:** reordering after creation (`sort_order` can be sent on
create only, as for lesson resources); copying files when a course is
duplicated (item 11: a copy shares the file, specs/course-duplicate.md). A
course delete cascades the rows but, like lesson resources today, does not
delete their stored objects. Deleting a resource removes its object only when
no other row still names it (0113).

## 3. Data model

`course_resources` — content (`contentScope`), the shape of `lesson_resources`:

| Column | Type | Notes |
|---|---|---|
| `id` | serial PK | |
| `organization_id` | integer NOT NULL | the owning course's org |
| `course_id` | integer NOT NULL | FK `(organization_id, course_id)` → `courses (organization_id, id)` ON DELETE CASCADE |
| `title` | text NOT NULL | 1–255 chars (DTO) |
| `resource_type` | text NOT NULL DEFAULT `'other'` | `pdf, ppt, doc, xls, link, other`; defaults from the mime type for an upload, `link` for a link |
| `source` | text NOT NULL | CHECK `upload` or `link` |
| `file_key`, `file_name`, `file_size_bytes`, `mime_type` | | upload only; size read from storage, never trusted from the client |
| `url` | text | link only |
| `sort_order` | integer NOT NULL DEFAULT 0 | next free on create unless sent |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

Index `idx_course_resources_org_course (organization_id, course_id, sort_order)`.

## 4. API contract

| Method | Path | Auth | Request | Response |
|---|---|---|---|---|
| GET | `/api/admin/courses/:courseId/resources` | admin (content read, any admin; cross-portal CONTENT_READERS) | `:courseId` int or public UUID | `{ resources: [Resource] }` |
| POST | `/api/admin/courses/:courseId/resources` | admin + `manage_courses` | `CreateResourceDto` (same as lesson resources): `{ title, source: 'upload'\|'link', file_key?, file_name?, mime_type?, url?, resource_type?, sort_order? }` | 201 `{ resource: Resource }` |
| DELETE | `/api/admin/course-resources/:id` | admin + `manage_courses` | — | `{ message: 'Resource deleted' }` |
| GET | `/api/admin/course-resources/:id/url` | admin (as GET list) | — | `{ url, expiresIn, title, fileName?, mimeType? }` |
| GET | `/api/learner/course-resources/:id/url` | learner, enrolled | — | same as above |

`Resource` = `{ id, course_id, title, resource_type, source, file_name, file_size_bytes, mime_type, url, sort_order, created_at }`.
The storage key is never returned.

`GET /api/learner/courses/:courseId` and `GET /api/admin/courses/:courseId/preview`
gain `course_resources: [{ id, title, resource_type, source, file_name, file_size_bytes, mime_type, url }]`
(`url` only for a link; an upload is opened through the `/url` route).

Upload flow (unchanged): `POST /api/admin/media/document/presign` (`upload_content`)
→ browser PUTs to the presigned URL → `POST .../resources` with `source: 'upload'`
and the returned `key`. The key must be under the document upload paths (400
otherwise) and exist in storage (422 otherwise); an object over the document
size limit is deleted and refused (422).

Errors: 404 course / resource not in the caller's reach (another org's, or a
delete of a platform course's file); 422 incomplete row ("An uploaded resource
needs its uploaded file." / "A linked resource needs a URL."), a platform
course, a live session's training, or an external certification's course;
403 learner not enrolled, or the course is a learning-path step that is still
locked; 404 for a learner when the course is unpublished; 503 when object
storage is not configured and an upload has to be signed.

## 6. Acceptance criteria

1. An admin adds a linked file and an uploaded file to a course, lists them in
   order, and deletes them; the stored object is dropped after the row.
2. Incomplete rows, unknown or foreign storage keys, and writes without
   `manage_courses` are refused; another org gets 404.
3. A platform course's files can be read but not changed; a session's training
   and an external certification's course refuse writes.
4. An enrolled learner sees the files on the course page and opens them; a
   learner not enrolled gets 403 (404 from another org); a path-locked course's
   files are 403 until the earlier step is done.
5. Files never carry a duration and never change learning hours or completion.

Covered by `test/course-resources.e2e-spec.ts` and `learner.service.spec.ts`.

### 6a. Journeys

- Admin, course builder → Files tab → "Add file" uploads via the document
  presign and calls POST; the list calls GET; the row's delete calls DELETE;
  clicking a file calls the admin `/url`.
- Learner, `/my-courses/:id` → "Course files" lists `course_resources`;
  clicking one calls the learner `/url` and opens the returned link.

## 7. Human checkpoints

Migration 0110 (new table, composite FK to `courses`).
