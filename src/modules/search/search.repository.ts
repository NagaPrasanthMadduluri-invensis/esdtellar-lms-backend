import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';

/**
 * The learner's search (Home's command palette). One query per group, each
 * capped, each scoped to what this learner may already see elsewhere:
 *
 * - courses: assigned to them, or open for self-enrolment (the catalogue's rule);
 * - paths: the ones they are enrolled on;
 * - sessions: the ones they are on the roster of;
 * - community: main-feed posts and posts in groups they joined, not removed;
 * - people: active learner-portal colleagues, as the kudos picker lists them;
 * - certificates: their own, not revoked.
 *
 * `pattern` arrives already escaped for ILIKE (see SearchService).
 */
@Injectable()
export class SearchRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  async courses(scope: OrgScope, userId: number, pattern: string, limit: number) {
    return this.db.all<{
      id: number;
      public_id: string | null;
      name: string;
      category: string | null;
      thumbnail_url: string | null;
      assigned: boolean;
    }>(sql`
      SELECT c.id, c.public_id, c.name, c.category, c.thumbnail_url,
             (a.id IS NOT NULL) AS assigned
        FROM courses c
   LEFT JOIN user_course_assignments a
          ON a.course_id = c.id AND a.user_id = ${userId} AND ${orgScope('a', scope)}
       WHERE ${contentScope('c', scope)}
         AND c.session_id IS NULL
         AND (a.id IS NOT NULL
              OR (c.self_enrol = 1 AND c.is_active = 1 AND c.archived_at IS NULL
                  AND c.external_certification_id IS NULL AND c.xapi_completion_id IS NULL))
         AND (c.name ILIKE ${pattern} ESCAPE '\\'
              OR c.description ILIKE ${pattern} ESCAPE '\\'
              OR c.category ILIKE ${pattern} ESCAPE '\\')
       ORDER BY (a.id IS NOT NULL) DESC, (c.name ILIKE ${pattern} ESCAPE '\\') DESC, c.name
       LIMIT ${limit}
    `);
  }

  async paths(scope: OrgScope, userId: number, pattern: string, limit: number) {
    return this.db.all<{ id: number; title: string; thumbnail_url: string | null; completed_at: string | null }>(sql`
      SELECT j.id, j.title, j.thumbnail_url, je.completed_at
        FROM journey_enrollments je
        JOIN journeys j ON j.id = je.journey_id
       WHERE je.user_id = ${userId} AND ${orgScope('je', scope)}
         AND (j.title ILIKE ${pattern} ESCAPE '\\' OR j.description ILIKE ${pattern} ESCAPE '\\')
       ORDER BY j.title
       LIMIT ${limit}
    `);
  }

  async sessions(scope: OrgScope, userId: number, pattern: string, limit: number) {
    return this.db.all<{
      id: number;
      title: string;
      session_type: string | null;
      date: string | null;
      start_time: string | null;
    }>(sql`
      SELECT s.id, s.title, s.session_type, s.date, s.start_time
        FROM session_roster sr
        JOIN sessions s ON s.id = sr.session_id
       WHERE sr.user_id = ${userId} AND ${orgScope('s', scope)}
         AND (s.title ILIKE ${pattern} ESCAPE '\\'
              OR s.description ILIKE ${pattern} ESCAPE '\\'
              OR s.trainer ILIKE ${pattern} ESCAPE '\\')
       ORDER BY s.date DESC NULLS LAST
       LIMIT ${limit}
    `);
  }

  async communityEnabled(scope: OrgScope): Promise<boolean> {
    const rows = await this.db.all<{ community_enabled: number }>(sql`
      SELECT community_enabled FROM organizations WHERE id = ${scope.organizationId}
    `);
    return Number(rows[0]?.community_enabled ?? 0) === 1;
  }

  async posts(scope: OrgScope, userId: number, pattern: string, limit: number) {
    return this.db.all<{
      public_id: string;
      type: string;
      title: string | null;
      body: string | null;
      created_at: string;
      first_name: string | null;
      last_name: string | null;
    }>(sql`
      SELECT p.public_id, p.type, p.title, p.body, p.created_at,
             u.first_name, u.last_name
        FROM community_posts p
        JOIN users u ON u.id = p.user_id
       WHERE ${orgScope('p', scope)}
         AND p.deleted_at IS NULL
         AND (p.group_id IS NULL
              OR EXISTS (SELECT 1 FROM community_group_members m
                          WHERE m.group_id = p.group_id AND m.user_id = ${userId}))
         AND (p.title ILIKE ${pattern} ESCAPE '\\' OR p.body ILIKE ${pattern} ESCAPE '\\')
       ORDER BY p.created_at DESC
       LIMIT ${limit}
    `);
  }

  async people(scope: OrgScope, userId: number, pattern: string, limit: number) {
    return this.db.all<{ id: number; name: string; department: string | null; avatar_url: string | null }>(sql`
      SELECT u.id,
             TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS name,
             u.department, u.avatar_url
        FROM users u
        JOIN roles r ON r.id = u.role_id
       WHERE ${orgScope('u', scope)}
         AND u.is_active = 1
         AND r.portal = 'learner'
         AND u.id <> ${userId}
         AND (u.first_name ILIKE ${pattern} ESCAPE '\\'
              OR u.last_name ILIKE ${pattern} ESCAPE '\\'
              OR TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) ILIKE ${pattern} ESCAPE '\\'
              OR u.department ILIKE ${pattern} ESCAPE '\\')
       ORDER BY name
       LIMIT ${limit}
    `);
  }

  async certificates(scope: OrgScope, userId: number, pattern: string, limit: number) {
    return this.db.all<{ public_id: string | null; code: string; name: string | null; issued_at: string }>(sql`
      SELECT cert.public_id, cert.certificate_code AS code,
             COALESCE(c.name, j.title) AS name, cert.issued_at
        FROM certificates cert
   LEFT JOIN courses c ON c.id = cert.course_id
   LEFT JOIN journeys j ON j.id = cert.journey_id
       WHERE cert.user_id = ${userId} AND ${orgScope('cert', scope)}
         AND cert.is_revoked = 0
         AND (c.name ILIKE ${pattern} ESCAPE '\\'
              OR j.title ILIKE ${pattern} ESCAPE '\\'
              OR cert.certificate_code ILIKE ${pattern} ESCAPE '\\')
       ORDER BY cert.issued_at DESC
       LIMIT ${limit}
    `);
  }
}
