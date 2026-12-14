import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { indiaTodaySql } from '@/database/india-time';
import { orgScope, type OrgScope } from '@/database/org-scope';

/**
 * The Course Catalogue read: what a learner may add to their own learning.
 *
 * Two queries, never two per row (§7.1) — one for the open courses and one
 * for the open sessions, each already carrying this learner's own state so
 * the page does not have to ask a second time whether they are in.
 *
 * Raw SQL, snake_case rows throughout (§10.10).
 *
 * THE SCOPE SPLIT IS THE THING TO GET RIGHT HERE, and it is §10.12's rule:
 *
 *   - a COURSE is content, so `contentScope` — a course Edstellar publishes
 *     to every tenant is one this learner may genuinely join;
 *   - the ENROLMENT counted against it is activity, so every subquery over
 *     `user_course_assignments` carries its own `orgScope`. Without that, a
 *     shared course would show this tenant a headcount made of another
 *     tenant's learners;
 *   - a SESSION is org-owned, so `orgScope` is the whole predicate — there
 *     is no platform-owned session to widen to (§10.15).
 */

export interface CatalogueCourseRow {
  id: number;
  public_id: string | null;
  name: string;
  description: string | null;
  thumbnail_url: string | null;
  category: string | null;
  is_mandatory: number;
  tags: string | null;
  lessons_count: number;
  duration_minutes: number;
  enrolled_count: number;
  /** 1 when this learner already holds it, by any route. */
  is_enrolled: number;
  /** The course's skill tags, '|'-joined by name, or null. */
  skills: string | null;
  rating_avg: string | null;
  rating_count: number;
  /** Availability (0112). */
  available_from: string | null;
  available_until: string | null;
  enrolment_requires_approval: number;
  seat_limit: number | null;
  /** 1 when this learner has a request waiting for an admin. */
  has_pending_request: number;
  /** This learner's latest DECIDED request: 'rejected' | 'approved' | null. */
  last_request_status: string | null;
  /** When this learner saved it for later (0129), or null. */
  saved_at: string | null;
}

export interface CatalogueSessionRow {
  id: number;
  title: string;
  description: string | null;
  thumbnail_url: string | null;
  session_type: string;
  date: string;
  end_date: string | null;
  start_time: string;
  end_time: string;
  venue_url: string;
  trainer: string;
  capacity: number;
  status: string;
  roster_count: number;
  waitlist_count: number;
  /** This learner's own state: on the roster, in the queue, or neither. */
  is_enrolled: number;
  is_waitlisted: number;
  my_batch_id: number | null;
  waitlist_batch_id: number | null;
  /** Null when this learner is not queuing. */
  waitlist_position: number | null;
}

@Injectable()
export class CatalogueRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * Published, non-archived, self-enrol courses this learner can see.
   *
   * `c.session_id IS NULL
         AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL` excludes a session's companion training: it is
   * reached by booking the session, and offering it here would enrol somebody
   * in a training with no sitting behind it (§10.7). The sessions half of the
   * catalogue is the right way in.
   */
  async openCourses(
    scope: OrgScope,
    userId: number,
  ): Promise<CatalogueCourseRow[]> {
    return this.db.all<CatalogueCourseRow>(sql`
      SELECT c.id,
             c.public_id,
             c.name,
             c.description,
             c.thumbnail_url,
             c.category,
             c.is_mandatory,
             c.tags,
             c.available_from,
             c.available_until,
             c.enrolment_requires_approval,
             c.seat_limit,
             -- This learner's own requests (0112): activity, own org.
             (SELECT COUNT(*)::int FROM course_enrolment_requests rq
               WHERE rq.course_id = c.id AND rq.user_id = ${userId}
                 AND rq.status = 'pending' AND ${orgScope('rq', scope)}
             ) AS has_pending_request,
             (SELECT rq.status FROM course_enrolment_requests rq
               WHERE rq.course_id = c.id AND rq.user_id = ${userId}
                 AND rq.status <> 'pending' AND ${orgScope('rq', scope)}
               ORDER BY rq.decided_at DESC NULLS LAST, rq.id DESC LIMIT 1
             ) AS last_request_status,
             (SELECT COUNT(*)::int FROM lessons l
               JOIN course_modules cm ON cm.id = l.module_id
              WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1
             ) AS lessons_count,
             (SELECT COALESCE(SUM(l.duration_minutes), 0)::int FROM lessons l
               JOIN course_modules cm ON cm.id = l.module_id
              WHERE cm.course_id = c.id AND l.is_active = 1 AND cm.is_active = 1
             ) AS duration_minutes,
             -- ACTIVITY against shared CONTENT, so its own orgScope (§10.12).
             (SELECT COUNT(*)::int FROM user_course_assignments uca
               WHERE uca.course_id = c.id AND ${orgScope('uca', scope)}
             ) AS enrolled_count,
             (SELECT COUNT(*)::int FROM user_course_assignments mine
               WHERE mine.course_id = c.id AND mine.user_id = ${userId}
             ) AS is_enrolled,
             -- Saved for later (0129): this learner's own row, own org.
             (SELECT sc.saved_at FROM saved_courses sc
               WHERE sc.course_id = c.id AND sc.user_id = ${userId} AND ${orgScope('sc', scope)}
             ) AS saved_at,
             -- Its skill tags, so Home can say why a course is worth taking
             -- ("Builds Data analysis", audit D4). The course is already
             -- scoped; course_skills is indexed on (course_id, skill_id).
             (SELECT string_agg(sk.name, '|' ORDER BY sk.name) FROM course_skills cs
               JOIN skills sk ON sk.id = cs.skill_id
              WHERE cs.course_id = c.id AND sk.is_active = 1
             ) AS skills,
             -- Its learners' rating, the same figure the course page's
             -- "Learner reviews" shows: each answer's OVERALL rating (its
             -- template's first rating question), integers 1 to 5 only.
             -- Activity against shared content, so its own orgScope.
             r.rating_avg,
             COALESCE(r.rating_count, 0)::int AS rating_count
        FROM courses c
        LEFT JOIN LATERAL (
          SELECT ROUND(AVG(v.n)::numeric, 1) AS rating_avg, COUNT(*)::int AS rating_count
            FROM (
              SELECT (cf.answers ->> (
                       SELECT q.id::text FROM feedback_template_questions q
                        WHERE q.template_id = cf.template_id AND q.question_type = 'rating'
                        ORDER BY q.sort_order, q.id LIMIT 1
                     )) AS raw
                FROM course_feedback cf
               WHERE cf.course_id = c.id AND ${orgScope('cf', scope)}
            ) a
            CROSS JOIN LATERAL (
              SELECT CASE WHEN a.raw ~ '^[1-5]$' THEN a.raw::int END AS n
            ) v
           WHERE v.n IS NOT NULL
        ) r ON TRUE
       WHERE c.self_enrol = 1
         AND c.is_active = 1
         AND c.archived_at IS NULL
         AND c.session_id IS NULL
         AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL
         AND c.organization_id IN (${scope.organizationId}, ${scope.platformOrganizationId})
         -- Availability (0112): outside its enrolment window a course is not
         -- offered. India days, both ends inclusive.
         AND (c.available_from IS NULL OR c.available_from <= ${indiaTodaySql()})
         AND (c.available_until IS NULL OR c.available_until >= ${indiaTodaySql()})
       ORDER BY c.name
    `);
  }

  /**
   * Self-enrol sessions still worth booking: not completed, not cancelled,
   * not archived.
   *
   * A session past its start time but not yet marked completed is still
   * listed — `display_status` calls that `in_progress` (§10.7) and a learner
   * joining a sitting that has begun is a real thing, so filtering on the
   * clock here would contradict the rest of the product.
   */
  async openSessions(
    scope: OrgScope,
    userId: number,
  ): Promise<CatalogueSessionRow[]> {
    return this.db.all<CatalogueSessionRow>(sql`
      SELECT s.id,
             s.title,
             s.description,
             tc.thumbnail_url,
             s.session_type,
             s.date,
             s.end_date,
             s.start_time,
             s.end_time,
             s.venue_url,
             s.trainer,
             s.capacity,
             s.status,
             (SELECT COUNT(*)::int FROM session_roster sr
               WHERE sr.session_id = s.id) AS roster_count,
             (SELECT COUNT(*)::int FROM session_waitlist w
               WHERE w.session_id = s.id) AS waitlist_count,
             (SELECT COUNT(*)::int FROM session_roster mine
               WHERE mine.session_id = s.id AND mine.user_id = ${userId}
             ) AS is_enrolled,
             (SELECT COUNT(*)::int FROM session_waitlist mq
               WHERE mq.session_id = s.id AND mq.user_id = ${userId}
             ) AS is_waitlisted,
             -- The learner's batch on their first placed date (0076).
             (SELECT m.batch_id FROM session_batch_members m
                JOIN session_dates sd ON sd.id = m.session_date_id
               WHERE m.session_id = s.id AND m.user_id = ${userId}
               ORDER BY sd.date LIMIT 1
             ) AS my_batch_id,
             (SELECT mq.batch_id FROM session_waitlist mq
               WHERE mq.session_id = s.id AND mq.user_id = ${userId}
             ) AS waitlist_batch_id,
             -- Where they stand in the queue, by arrival. Sent with the list
             -- rather than only in the enrol response, or a refresh would
             -- lose it and the page could only say "you are waiting".
             (SELECT COUNT(*)::int + 1 FROM session_waitlist earlier
                JOIN session_waitlist me
                  ON me.session_id = s.id AND me.user_id = ${userId}
               WHERE earlier.session_id = s.id
                 -- Position within the same queue (0074): the batch, or the session.
                 AND earlier.batch_id IS NOT DISTINCT FROM me.batch_id
                 AND earlier.created_at < me.created_at
             ) AS waitlist_position
        FROM sessions s
        -- The companion training carries the picture (§10.10): a session has
        -- no thumbnail column of its own, and the card here is the same card
        -- My Sessions shows.
   LEFT JOIN courses tc ON tc.session_id = s.id
       WHERE s.enroll_mode = 'self'
         AND s.status NOT IN ('completed', 'cancelled')
         AND s.archived_at IS NULL
         AND ${orgScope('s', scope)}
       ORDER BY s.date, s.start_time
    `);
  }

  /* ── Saved for later (0129) ── */

  /** Save (idempotent); returns when it was saved. */
  async save(scope: OrgScope, userId: number, courseId: number): Promise<string> {
    const rows = await this.db.all<{ saved_at: string }>(sql`
      INSERT INTO saved_courses (organization_id, user_id, course_id)
      VALUES (${scope.organizationId}, ${userId}, ${courseId})
      ON CONFLICT (user_id, course_id) DO UPDATE SET saved_at = saved_courses.saved_at
      RETURNING saved_at
    `);
    return rows[0].saved_at;
  }

  async unsave(scope: OrgScope, userId: number, courseId: number): Promise<boolean> {
    const rows = await this.db.all<{ course_id: number }>(sql`
      DELETE FROM saved_courses sc
       WHERE sc.user_id = ${userId} AND sc.course_id = ${courseId} AND ${orgScope('sc', scope)}
      RETURNING course_id
    `);
    return rows.length > 0;
  }
}
