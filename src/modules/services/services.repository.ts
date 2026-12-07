import { Injectable } from '@nestjs/common';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import {
  edstellarCourses,
  serviceRequestMessages,
  serviceRequests,
} from '@/database/schema';
import { orgScope, type OrgScope } from '@/database/org-scope';

/** Which side of the conversation is asking. Decides the unread rule. */
export type ThreadSide = 'org' | 'edstellar';

export interface ServiceRequestListRow {
  id: number;
  ref_no: string;
  kind: string;
  service: string;
  course_count: number;
  timeline: string | null;
  budget: string | null;
  status: string;
  response_note: string | null;
  contact_name: string;
  contact_email: string;
  created_at: string;
  last_message_at: string | null;
  unread_count: number;
}

export interface PlatformRequestListRow extends ServiceRequestListRow {
  organization_id: number;
  organization_name: string;
  updated_at: string;
}

export interface ServiceRequestDetailRow extends ServiceRequestListRow {
  answers: unknown;
  courses: unknown;
  training: unknown;
  updated_at: string;
}

export interface PlatformRequestDetailRow
  extends ServiceRequestDetailRow,
    PlatformRequestListRow {
  requested_by_name: string | null;
}

export interface CourseSearchRow {
  public_id: string;
  name: string;
  category: string;
  description: string;
}

export interface MessageRow {
  id: number;
  kind: string;
  side: string;
  author_name: string;
  body: string | null;
  status_from: string | null;
  status_to: string | null;
  created_at: string;
}

/** What posting a message needs to know about its request. */
export interface MessagingTarget {
  id: number;
  organization_id: number;
  organization_name: string;
  ref_no: string;
  status: string;
  requested_by: number | null;
  requester_active: boolean;
}

export interface NewServiceRequest {
  refNo: string;
  service: string;
  answers: Record<string, unknown>;
  timeline: string | null;
  budget: string | null;
  requestedBy: number;
  contactName: string;
  contactEmail: string;
  kind?: string;
  courses?: Array<{ public_id: string; name: string; category: string }>;
  training?: Record<string, unknown> | null;
}

export interface NewMessage {
  requestId: number;
  organizationId: number;
  kind: 'message' | 'status';
  side: ThreadSide;
  authorUserId: number | null;
  authorName: string;
  body?: string | null;
  statusFrom?: string | null;
  statusTo?: string | null;
}

@Injectable()
export class ServicesRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /**
   * The conversation aggregate every request read joins in: when the thread
   * last moved, and how many rows the OTHER side has written since this side
   * last opened it (all of them when it never has). One LATERAL aggregate per
   * request, so a list of 50 requests is still one query, never 50.
   */
  private thread(side: ThreadSide): SQL {
    const other = side === 'org' ? 'edstellar' : 'org';
    const marker =
      side === 'org' ? sql`sr.org_last_read_at` : sql`sr.edstellar_last_read_at`;
    return sql`
      LEFT JOIN LATERAL (
        SELECT max(m.created_at) AS last_message_at,
               (count(*) FILTER (
                  WHERE m.side = ${other}
                    AND (${marker} IS NULL OR m.created_at > ${marker})
               ))::int AS unread_count
          FROM service_request_messages m
         WHERE m.request_id = sr.id
      ) t ON TRUE`;
  }

  private readonly listColumns = sql`
    sr.id, sr.ref_no, sr.kind, sr.service,
    jsonb_array_length(sr.courses)::int AS course_count,
    sr.timeline, sr.budget, sr.status, sr.response_note,
    sr.contact_name, sr.contact_email, sr.created_at,
    t.last_message_at, t.unread_count`;

  private readonly detailColumns = sql`
    sr.answers, sr.courses, sr.training, sr.updated_at`;

  /**
   * This organization's requests, newest first.
   *
   * `orgScope`, and there is no content half to this query: a request is
   * activity. The service CATALOGUE is shared by every tenant, but a request
   * against it belongs to exactly one (§10.12).
   *
   * `answers` is deliberately NOT selected. The list renders columns, and the
   * questionnaire can run to forty fields of free text that no row on screen
   * shows (§7.3).
   */
  async list(scope: OrgScope, limit: number, offset: number) {
    return this.db.all<ServiceRequestListRow>(sql`
      SELECT ${this.listColumns}
        FROM service_requests sr
        ${this.thread('org')}
       WHERE ${orgScope('sr', scope)}
       ORDER BY sr.created_at DESC, sr.id DESC
       LIMIT ${limit} OFFSET ${offset}
    `);
  }

  /** Total in this org, for the pager and the KPI tiles. */
  async counts(scope: OrgScope) {
    const rows = await this.db.all<{ status: string; n: number }>(sql`
      SELECT status, COUNT(*)::int AS n
      FROM service_requests sr
      WHERE ${orgScope('sr', scope)}
      GROUP BY status
    `);
    return rows;
  }

  /** One request with its full questionnaire and training details. */
  async findById(scope: OrgScope, id: number) {
    const rows = await this.db.all<ServiceRequestDetailRow>(sql`
      SELECT ${this.listColumns}, ${this.detailColumns}
        FROM service_requests sr
        ${this.thread('org')}
       WHERE sr.id = ${id} AND ${orgScope('sr', scope)}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * The next reference number for this organization.
   *
   * Computed in SQL from the highest existing number rather than from
   * `COUNT(*)`: deleting a request must not make the next one reuse a
   * reference somebody has already quoted in an email. The unique index is
   * what actually guarantees it — this only has to be right almost always,
   * and the insert is what fails if two admins submit in the same
   * millisecond.
   */
  async nextRefNo(scope: OrgScope, year: number): Promise<string> {
    const prefix = `REQ-${year}-`;
    const rows = await this.db.all<{ n: number | null }>(sql`
      SELECT MAX(NULLIF(regexp_replace(ref_no, '^.*-', ''), '')::int) AS n
      FROM service_requests sr
      WHERE ${orgScope('sr', scope)} AND sr.ref_no LIKE ${prefix + '%'}
    `);
    const next = Number(rows[0]?.n ?? 0) + 1;
    return `${prefix}${String(next).padStart(4, '0')}`;
  }

  /* ── Edstellar course list ─────────────────────────────────────────────
     PLATFORM-OWNED data (0097): no organization_id, so neither orgScope nor
     contentScope applies. Every tenant admin with `request_services` reads
     the same list, the way every tenant reads the same service catalogue. */

  /**
   * Active courses, best match first when a query is given, else by name.
   * The tsquery arrives as a bound parameter, never as SQL text.
   */
  async searchCourses(filters: {
    tsquery: string | null;
    category?: string;
    limit: number;
    offset: number;
  }) {
    const query = filters.tsquery
      ? sql`to_tsquery('simple', ${filters.tsquery})`
      : null;
    const match = query ? sql`AND c.search @@ ${query}` : sql``;
    const category = filters.category
      ? sql`AND c.category = ${filters.category}`
      : sql``;
    const rank = query ? sql`ts_rank(c.search, ${query}) DESC,` : sql``;

    const [courses, totals] = await Promise.all([
      this.db.all<CourseSearchRow>(sql`
        SELECT c.public_id, c.name, c.category, c.description
          FROM edstellar_courses c
         WHERE c.is_active ${match} ${category}
         ORDER BY ${rank} lower(c.name), c.id
         LIMIT ${filters.limit} OFFSET ${filters.offset}
      `),
      this.db.all<{ n: number }>(sql`
        SELECT COUNT(*)::int AS n
          FROM edstellar_courses c
         WHERE c.is_active ${match} ${category}
      `),
    ]);
    return { courses, total: Number(totals[0]?.n ?? 0) };
  }

  /** Categories of the active courses, with how many each holds. */
  async courseCategories() {
    return this.db.all<{ name: string; count: number }>(sql`
      SELECT c.category AS name, COUNT(*)::int AS count
        FROM edstellar_courses c
       WHERE c.is_active
       GROUP BY c.category
       ORDER BY c.category
    `);
  }

  /** The active courses among these public ids, in ONE query. */
  async findActiveCoursesByPublicIds(publicIds: string[]) {
    if (publicIds.length === 0) return [];
    return this.db
      .select({
        public_id: edstellarCourses.publicId,
        name: edstellarCourses.name,
        category: edstellarCourses.category,
      })
      .from(edstellarCourses)
      .where(
        and(
          inArray(edstellarCourses.publicId, publicIds),
          eq(edstellarCourses.isActive, true),
        ),
      );
  }

  /* ── Conversation ──────────────────────────────────────────────────── */

  /**
   * The facts posting a message needs. `scope` set means an org admin is
   * asking, and another org's request then simply is not found (404). Left
   * out, it is the Platform view, which is cross-tenant by design.
   */
  async findForMessaging(
    id: number,
    scope?: OrgScope,
  ): Promise<MessagingTarget | null> {
    const scoped = scope ? sql`AND ${orgScope('sr', scope)}` : sql``;
    const rows = await this.db.all<MessagingTarget>(sql`
      SELECT sr.id, sr.organization_id, o.name AS organization_name,
             sr.ref_no, sr.status, sr.requested_by,
             COALESCE(u.is_active = 1, FALSE) AS requester_active
        FROM service_requests sr
        JOIN organizations o ON o.id = sr.organization_id
        LEFT JOIN users u ON u.id = sr.requested_by
       WHERE sr.id = ${id} ${scoped}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /** Oldest first. `scope` set filters on the denormalised organization_id. */
  async listMessages(
    requestId: number,
    limit: number,
    offset: number,
    scope?: OrgScope,
  ) {
    const scoped = scope ? sql`AND ${orgScope('m', scope)}` : sql``;
    const [messages, totals] = await Promise.all([
      this.db.all<MessageRow>(sql`
        SELECT m.id, m.kind, m.side, m.author_name, m.body,
               m.status_from, m.status_to, m.created_at
          FROM service_request_messages m
         WHERE m.request_id = ${requestId} ${scoped}
         ORDER BY m.created_at, m.id
         LIMIT ${limit} OFFSET ${offset}
      `),
      this.db.all<{ n: number }>(sql`
        SELECT COUNT(*)::int AS n
          FROM service_request_messages m
         WHERE m.request_id = ${requestId} ${scoped}
      `),
    ]);
    return { messages, total: Number(totals[0]?.n ?? 0) };
  }

  async insertMessage(input: NewMessage): Promise<MessageRow> {
    const [row] = await this.db
      .insert(serviceRequestMessages)
      .values(this.messageValues(input))
      .returning({
        id: serviceRequestMessages.id,
        kind: serviceRequestMessages.kind,
        side: serviceRequestMessages.side,
        author_name: serviceRequestMessages.authorName,
        body: serviceRequestMessages.body,
        status_from: serviceRequestMessages.statusFrom,
        status_to: serviceRequestMessages.statusTo,
        created_at: serviceRequestMessages.createdAt,
      });
    return row;
  }

  /** `clock_timestamp()`, not `now()`: rows in one transaction must order. */
  private messageValues(input: NewMessage) {
    return {
      requestId: input.requestId,
      organizationId: input.organizationId,
      kind: input.kind,
      side: input.side,
      authorUserId: input.authorUserId,
      authorName: input.authorName,
      body: input.body ?? null,
      statusFrom: input.statusFrom ?? null,
      statusTo: input.statusTo ?? null,
      createdAt: sql`clock_timestamp()`,
    };
  }

  /** Opening the conversation clears this side's unread count. */
  async markRead(id: number, side: ThreadSide, scope?: OrgScope) {
    const column =
      side === 'org'
        ? sql`org_last_read_at`
        : sql`edstellar_last_read_at`;
    const scoped = scope ? sql`AND ${orgScope('service_requests', scope)}` : sql``;
    await this.db.run(sql`
      UPDATE service_requests
         SET ${column} = now()
       WHERE id = ${id} ${scoped}
    `);
  }

  /* ── Platform (super-admin) ────────────────────────────────────────────
     CROSS-TENANT ON PURPOSE, and the only methods here that are. Every other
     read in this repository is `orgScope`d because a request belongs to one
     tenant; these exist because Edstellar's own staff are the people who
     ACTION them, and they sit behind `@PlatformAdmin()` — §10.14 said this
     view must be its own guarded route and never a widening of the org one.
     That is what these are. */

  /** Every tenant's requests, newest first, with the organization named. */
  async listAllForPlatform(filters: {
    status?: string;
    kind?: string;
    organizationId?: number;
    limit: number;
    offset: number;
  }) {
    const statusFilter = filters.status
      ? sql`AND sr.status = ${filters.status}`
      : sql``;
    const kindFilter = filters.kind ? sql`AND sr.kind = ${filters.kind}` : sql``;
    const orgFilter = filters.organizationId
      ? sql`AND sr.organization_id = ${filters.organizationId}`
      : sql``;

    return this.db.all<PlatformRequestListRow>(sql`
      SELECT ${this.listColumns}, sr.organization_id,
             o.name AS organization_name, sr.updated_at
        FROM service_requests sr
        JOIN organizations o ON o.id = sr.organization_id
        ${this.thread('edstellar')}
       WHERE TRUE ${statusFilter} ${kindFilter} ${orgFilter}
       ORDER BY sr.created_at DESC, sr.id DESC
       LIMIT ${filters.limit} OFFSET ${filters.offset}
    `);
  }

  /** Counts per status across every tenant, for the queue's KPI strip. */
  async platformCounts() {
    return this.db.all<{ status: string; n: number }>(sql`
      SELECT status, COUNT(*)::int AS n FROM service_requests GROUP BY status
    `);
  }

  /** One request with its full questionnaire, from any tenant. */
  async findByIdForPlatform(id: number) {
    const rows = await this.db.all<PlatformRequestDetailRow>(sql`
      SELECT ${this.listColumns}, ${this.detailColumns},
             sr.organization_id, o.name AS organization_name,
             NULLIF(btrim(u.first_name || ' ' || u.last_name), '')
               AS requested_by_name
        FROM service_requests sr
        JOIN organizations o ON o.id = sr.organization_id
        LEFT JOIN users u ON u.id = sr.requested_by
        ${this.thread('edstellar')}
       WHERE sr.id = ${id}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * Move a request along and write Edstellar's reply, in ONE transaction:
   * the note as a message first, then the status line, then the row itself,
   * so a closing note is allowed and the thread reads in the order it
   * happened.
   *
   * The ONLY writer of `status` and `response_note`. A tenant cannot reach
   * this — marking your own request "Proposal sent" would make the status
   * meaningless. `response_note` is the compatibility mirror of the latest
   * note and is left alone when this call carries none.
   */
  async respond(
    id: number,
    input: {
      status: string;
      note: string | null;
      organizationId: number;
      authorUserId: number | null;
      authorName: string;
    },
  ) {
    return this.db.transaction(async (tx) => {
      // Lock the row so two concurrent replies cannot both record the same
      // "from" status.
      const locked = (await tx.execute(
        sql`SELECT status FROM service_requests WHERE id = ${id} FOR UPDATE`,
      )) as unknown as { rows: Array<{ status: string }> };
      const statusFrom = locked.rows[0]?.status ?? null;
      if (statusFrom === null) return null;
      const changed = statusFrom !== input.status;
      // Nothing to say and nothing to change: write nothing.
      if (!input.note && !changed) return { id, changed: false };

      const common = {
        requestId: id,
        organizationId: input.organizationId,
        side: 'edstellar' as const,
        authorUserId: input.authorUserId,
        authorName: input.authorName,
      };
      if (input.note) {
        await tx
          .insert(serviceRequestMessages)
          .values(this.messageValues({ ...common, kind: 'message', body: input.note }));
      }
      if (changed) {
        await tx.insert(serviceRequestMessages).values(
          this.messageValues({
            ...common,
            kind: 'status',
            statusFrom,
            statusTo: input.status,
          }),
        );
      }
      const [updated] = await tx
        .update(serviceRequests)
        .set({
          status: input.status,
          responseNote: input.note ?? sql`response_note`,
          updatedAt: sql`now()`,
        })
        .where(eq(serviceRequests.id, id))
        .returning({ id: serviceRequests.id });
      return updated ? { id: updated.id, changed } : null;
    });
  }

  /** Activity: takes the CALLER's org, always. */
  async create(scope: OrgScope, input: NewServiceRequest) {
    const [created] = await this.db
      .insert(serviceRequests)
      .values({
        organizationId: scope.organizationId,
        refNo: input.refNo,
        service: input.service,
        answers: input.answers,
        timeline: input.timeline,
        budget: input.budget,
        requestedBy: input.requestedBy,
        contactName: input.contactName,
        contactEmail: input.contactEmail,
        kind: input.kind ?? 'service',
        courses: input.courses ?? [],
        training: input.training ?? null,
      })
      .returning({ id: serviceRequests.id });
    return created;
  }
}
