import { catalogueAction, seatsLeft } from '@/common/course-availability';
import { seatsAcrossDates } from '@/common/session-schedule';
import { Injectable, NotFoundException } from '@nestjs/common';

import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { CoursesService } from '@/modules/courses/courses.service';
import { SessionsService } from '@/modules/sessions/sessions.service';

import { CatalogueRepository, type CatalogueCourseRow } from './catalogue.repository';

/**
 * "What may I join?" — one read over two capabilities.
 *
 * The LIST lives here because it is its own question and neither Courses nor
 * Sessions can answer half of it. The WRITES do not: enrolling delegates to
 * `CoursesService.selfEnrol` and `SessionsService.selfEnrol`, because a
 * roster write is a session rule (it creates the companion training
 * assignment, §10.7) and an assignment is a course rule. The module, never
 * the repository (§3.2) — this service cannot reach past either of them into
 * their tables.
 */
@Injectable()
export class CatalogueService {
  constructor(
    private readonly repository: CatalogueRepository,
    private readonly courses: CoursesService,
    private readonly sessions: SessionsService,
  ) {}

  /** One catalogue course row, the shape the list and Saved for later both send. */
  shapeCourse(row: CatalogueCourseRow) {
    const isEnrolled = row.is_enrolled > 0;
    const hasPending = row.has_pending_request > 0;
    const requiresApproval = Number(row.enrolment_requires_approval ?? 0) === 1;
    // Seats are this org's assignments, completed ones included (0112).
    const left = seatsLeft(row.seat_limit, row.enrolled_count);
    return {
      id: row.id,
      // Public uuid so an "already yours" card links to /my-courses/<uuid> (0046).
      public_id: row.public_id ?? null,
      name: row.name,
      description: row.description,
      thumbnail_url: row.thumbnail_url,
      category: row.category,
      is_mandatory: row.is_mandatory === 1,
      tags: row.tags,
      lessons_count: row.lessons_count,
      duration_minutes: row.duration_minutes,
      enrolled_count: row.enrolled_count,
      is_enrolled: isEnrolled,
      // Saved for later (0129). Enrolling does not unsave it.
      is_saved: row.saved_at !== null && row.saved_at !== undefined,
      skills: row.skills ? row.skills.split('|') : [],
      // Stars only once three people have rated it: one or two ratings
      // are an anecdote, not a verdict (the trainer's own rule, §10.20).
      rating:
        Number(row.rating_count) >= 3 && row.rating_avg !== null
          ? { average: Number(row.rating_avg), count: Number(row.rating_count) }
          : null,
      /*
       * Availability (0112). `enrol_action` is the one thing the card's
       * button needs: enrolled | requested | full | request | enrol —
       * derived here, beside the write that enforces it.
       */
      available_from: row.available_from ?? null,
      available_until: row.available_until ?? null,
      enrolment_requires_approval: requiresApproval,
      seat_limit: row.seat_limit ?? null,
      seats_left: left,
      is_full: left !== null && left <= 0,
      request_status: hasPending ? 'pending' : (row.last_request_status ?? null),
      enrol_action: catalogueAction({
        isEnrolled,
        hasPendingRequest: hasPending,
        requiresApproval,
        seatsLeft: left,
      }),
    };
  }

  /* ── Saved for later (0129) ── */

  /**
   * The learner's saved courses that are still open to them in the catalogue,
   * newest saved first, each in the catalogue card's shape. A saved course
   * that has left the catalogue (archived, out of its window) is not listed.
   */
  async savedList(scope: OrgScope, userId: number) {
    const rows = await this.repository.openCourses(scope, userId);
    const items = rows
      .filter((r) => r.saved_at !== null && r.saved_at !== undefined)
      .sort((a, b) => String(b.saved_at).localeCompare(String(a.saved_at)))
      .map((r) => ({
        course_id: Number(r.id),
        public_id: r.public_id ?? null,
        saved_at: r.saved_at as string,
        course: this.shapeCourse(r),
      }));
    return { items };
  }

  /** Save a course for later. Only a course open to the learner in the catalogue. */
  async save(scope: OrgScope, userId: number, courseId: number) {
    const open = await this.repository.openCourses(scope, userId);
    if (!open.some((r) => Number(r.id) === courseId)) {
      throw new NotFoundException('Course not found in the catalogue');
    }
    const savedAt = await this.repository.save(scope, userId, courseId);
    return { saved: true as const, saved_at: savedAt };
  }

  /** Remove a saved course. Removing one that was not saved is still 204. */
  async unsave(scope: OrgScope, userId: number, courseId: number): Promise<void> {
    await this.repository.unsave(scope, userId, courseId);
  }

  async list(scope: OrgScope, userId: number) {
    const [courses, sessions] = await Promise.all([
      this.repository.openCourses(scope, userId),
      this.repository.openSessions(scope, userId),
    ]);

    // Sittings derived by the one rule the admin list uses (0074), so a batch
    // shows the same seats here as everywhere else.
    const sittings = await this.sessions.sittingsFor(
      scope,
      sessions as unknown as Record<string, unknown>[],
    );
    const schedules = await this.sessions.scheduleFor(scope, sessions.map((x) => Number(x.id)));

    return {
      courses: courses.map((row) => this.shapeCourse(row)),
      sessions: sessions.map((row) => {
        const rowSittings = sittings.get(Number(row.id)) ?? [];
        // With batches, the session's seats are the sum of its OPEN batches'
        // (bookable and dated): that is what a learner can actually take.
        // A learner attends every date (0076), so the places they can take
        // are those of the TIGHTEST date: per date, the sum over its open
        // batches, then the smallest of those.
        const hasBatches = rowSittings.some((x) => x.batch_id !== null);
        const bookable = rowSittings.filter((x) => x.status === 'scheduled' && x.start_date);
        const across = seatsAcrossDates(bookable);
        const capacity = hasBatches ? across.capacity : row.capacity;
        const seatsLeft = hasBatches
          ? across.available
          : Math.max(0, row.capacity - row.roster_count);
        return {
          id: row.id,
          title: row.title,
          description: row.description,
          thumbnail_url: row.thumbnail_url,
          session_type: row.session_type,
          date: row.date,
          end_date: row.end_date ?? null,
          start_time: row.start_time,
          end_time: row.end_time,
          venue_url: row.venue_url,
          trainer: row.trainer,
          capacity,
          roster_count: row.roster_count,
          waitlist_count: row.waitlist_count,
          /**
           * Derived here and sent down, so the button and the meter cannot
           * disagree with each other or with what the write will actually do
           * — the browser recomputing "is it full" is a second definition of
           * full, and the API is the one that enforces it.
           */
          seats_left: seatsLeft,
          is_full: capacity > 0 && seatsLeft === 0,
          sittings: rowSittings,
          ...(schedules.get(Number(row.id)) ?? { schedule: [], dates_text: '', rescheduled: false }),
          my_batch_id: row.my_batch_id ?? null,
          waitlist_batch_id: row.waitlist_batch_id ?? null,
          is_enrolled: row.is_enrolled > 0,
          is_waitlisted: row.is_waitlisted > 0,
          waitlist_position:
            row.is_waitlisted > 0 ? (row.waitlist_position ?? null) : null,
        };
      }),
    };
  }

  enrolCourse(scope: OrgScope, courseId: number, user: AuthenticatedUser) {
    return this.courses.selfEnrol(scope, courseId, user);
  }

  enrolSession(scope: OrgScope, sessionId: number, user: AuthenticatedUser, batchId?: number, batchIds?: number[]) {
    return this.sessions.selfEnrol(scope, sessionId, user, batchId, batchIds);
  }

  leaveSession(scope: OrgScope, sessionId: number, user: AuthenticatedUser) {
    return this.sessions.selfLeave(scope, sessionId, user);
  }
}
