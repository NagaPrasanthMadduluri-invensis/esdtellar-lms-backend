import { localDay } from '@/tz';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import {
  CLOSED_REQUEST_MESSAGE,
  COURSE_TRAINING_SERVICE,
  isClosedStatus,
  MESSAGE_MAX_LENGTH,
  REQUEST_STATUSES,
  toPrefixTsQuery,
} from '@/common/edstellar-services';
import { ActivityService } from '@/modules/activity/activity.service';

import {
  ServicesRepository,
  type MessagingTarget,
  type ServiceRequestDetailRow,
  type ThreadSide,
} from './services.repository';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { actorLabel } from '@/common/notifications';
import type { CreateCourseRequestDto } from './dto/course-request.dto';
import type {
  CreateServiceRequestDto,
  RespondToRequestDto,
} from './dto/service-request.dto';

const DEFAULT_LIMIT = 50;
const COURSE_DEFAULT_LIMIT = 20;
const COURSE_MAX_LIMIT = 50;
const MESSAGE_DEFAULT_LIMIT = 200;
const MESSAGE_MAX_LIMIT = 500;
const NOTIFICATION_BODY_CHARS = 200;

/** Never an email: tenants read this name on Edstellar's side of the thread. */
function staffName(actor: AuthenticatedUser): string {
  const name = `${actor.firstName ?? ''} ${actor.lastName ?? ''}`.trim();
  return name || 'Edstellar';
}

const clamp = (value: number | undefined, fallback: number, max: number) =>
  Math.min(Math.max(Math.trunc(value ?? fallback), 1), max);

/** `closed` is derived from the status, never stored. */
function withClosed<T extends { status: string }>(row: T) {
  return { ...row, closed: isClosedStatus(row.status) };
}

@Injectable()
export class ServicesService {
  constructor(
    private readonly repository: ServicesRepository,
    private readonly activity: ActivityService,
    /** Best-effort (§8.4) — `notify` cannot throw. */
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * One status tally for the KPI tiles, reduced from ONE grouped query so the
   * tiles cannot disagree with each other (§10.12).
   */
  private tally(rows: Array<{ status: string; n: number }>) {
    const byStatus = Object.fromEntries(
      REQUEST_STATUSES.map((s) => [s, 0]),
    ) as Record<string, number>;
    let total = 0;
    for (const row of rows) {
      byStatus[row.status] = Number(row.n);
      total += Number(row.n);
    }
    return { ...byStatus, total };
  }

  /** This organization's requests, plus a count per status for the tiles. */
  async list(scope: OrgScope, limit = DEFAULT_LIMIT, offset = 0) {
    const [requests, counts] = await Promise.all([
      this.repository.list(scope, limit, offset),
      this.repository.counts(scope),
    ]);
    return { requests: requests.map(withClosed), counts: this.tally(counts) };
  }

  async get(scope: OrgScope, id: number) {
    const request = await this.repository.findById(scope, id);
    if (!request) throw new NotFoundException('Service request not found');
    return { request: this.shape(request) };
  }

  /* ── Edstellar course list ─────────────────────────────────────────── */

  /**
   * Type-ahead and the Skill catalogue. A query with nothing searchable in it
   * (only punctuation) lists by name rather than returning nothing.
   */
  async searchCourses(query: {
    q?: string;
    category?: string;
    limit?: number;
    offset?: number;
  }) {
    return this.repository.searchCourses({
      tsquery: toPrefixTsQuery(query.q),
      category: query.category || undefined,
      limit: clamp(query.limit, COURSE_DEFAULT_LIMIT, COURSE_MAX_LIMIT),
      offset: Math.max(Math.trunc(query.offset ?? 0), 0),
    });
  }

  async courseCategories() {
    return { categories: await this.repository.courseCategories() };
  }

  /* ── Platform (super-admin) ───────────────────────────────────────────
     Behind `@PlatformAdmin()`. These are the only methods in this service
     that cross tenants, and the only writer of a request's status. */

  async listForPlatform(query: {
    status?: string;
    kind?: string;
    organization_id?: number;
    limit?: number;
    offset?: number;
  }) {
    const [requests, counts] = await Promise.all([
      this.repository.listAllForPlatform({
        status: query.status,
        kind: query.kind,
        organizationId: query.organization_id,
        limit: query.limit ?? 100,
        offset: query.offset ?? 0,
      }),
      this.repository.platformCounts(),
    ]);
    return { requests: requests.map(withClosed), counts: this.tally(counts) };
  }

  async getForPlatform(id: number) {
    const row = await this.repository.findByIdForPlatform(id);
    if (!row) throw new NotFoundException('Service request not found');
    return { request: this.shape(row) };
  }

  /**
   * Move it along and write the reply the tenant will see. A note becomes an
   * Edstellar message in the conversation, a changed status becomes a status
   * line, in one transaction. An unchanged status writes no status line.
   */
  async respond(id: number, dto: RespondToRequestDto, actor: AuthenticatedUser) {
    const existing = await this.repository.findForMessaging(id);
    if (!existing) throw new NotFoundException('Service request not found');

    const note = dto.response_note?.trim() || null;
    this.checkLength(note);
    // The repository reads the current status under a row lock.
    const updated = await this.repository.respond(id, {
      status: dto.status,
      note,
      organizationId: Number(existing.organization_id),
      authorUserId: actor.userId,
      authorName: staffName(actor),
    });
    if (!updated) throw new NotFoundException('Service request not found');

    // Tell the TENANT that Edstellar replied, unless nothing changed.
    const organizationId = Number(existing.organization_id);
    if ((note || updated.changed) && Number.isInteger(organizationId)) {
      void (async () => {
        void this.notifications.notify({
          userIds: await this.notifications.adminsOf(organizationId),
          organizationId,
          type: 'service_request_answered',
          title: `Edstellar replied about ${existing.ref_no}`,
          body: note || `Status is now ${dto.status.replace(/_/g, ' ')}.`,
          link: `/admin/services?request=${id}`,
          subjectType: 'service_request',
          subjectId: id,
          actorName: 'Edstellar',
        });
      })().catch(() => undefined);
    }

    return this.getForPlatform(id);
  }

  /* ── Conversation ──────────────────────────────────────────────────── */

  async listMessages(
    scope: OrgScope | null,
    id: number,
    query: { limit?: number; offset?: number },
  ) {
    const target = await this.target(id, scope);
    const { messages, total } = await this.repository.listMessages(
      id,
      clamp(query.limit, MESSAGE_DEFAULT_LIMIT, MESSAGE_MAX_LIMIT),
      Math.max(Math.trunc(query.offset ?? 0), 0),
      scope ?? undefined,
    );
    return { messages, total, closed: isClosedStatus(target.status) };
  }

  /** Org admin writes. Another org's request is a 404, never a 403. */
  async postOrgMessage(
    scope: OrgScope,
    actor: AuthenticatedUser,
    id: number,
    body: string,
  ) {
    return this.post('org', scope, actor, id, body);
  }

  /** Edstellar writes. Platform routes only. */
  async postPlatformMessage(actor: AuthenticatedUser, id: number, body: string) {
    return this.post('edstellar', null, actor, id, body);
  }

  async markRead(side: ThreadSide, scope: OrgScope | null, id: number) {
    await this.target(id, scope);
    await this.repository.markRead(id, side, scope ?? undefined);
    return { ok: true };
  }

  /**
   * The database counts code points, the DTO's validator counts UTF-16 units
   * and skips variation selectors, so the two can disagree on emoji. Count
   * the way Postgres does, so the check constraint can never answer 500.
   */
  private checkLength(text: string | null) {
    if (text && [...text].length > MESSAGE_MAX_LENGTH) {
      throw new BadRequestException(
        `body must be ${MESSAGE_MAX_LENGTH} characters or fewer`,
      );
    }
  }

  private async target(id: number, scope: OrgScope | null) {
    const target = await this.repository.findForMessaging(id, scope ?? undefined);
    if (!target) throw new NotFoundException('Service request not found');
    return target;
  }

  private async post(
    side: ThreadSide,
    scope: OrgScope | null,
    actor: AuthenticatedUser,
    id: number,
    body: string,
  ) {
    this.checkLength(body);
    const target = await this.target(id, scope);
    if (isClosedStatus(target.status)) {
      throw new ConflictException(CLOSED_REQUEST_MESSAGE);
    }

    const message = await this.repository.insertMessage({
      requestId: id,
      // From the request row, never from the caller.
      organizationId: Number(target.organization_id),
      kind: 'message',
      side,
      authorUserId: actor.userId,
      authorName: side === 'edstellar' ? staffName(actor) : actorLabel(actor),
      body,
    });

    void this.notifyMessage(side, target, actor, body);
    return { message };
  }

  /**
   * An Edstellar message goes to the requester, or to the organization's
   * admins when that person is gone or inactive. An org message goes to
   * Edstellar's staff, the inbox new requests already reach. Best-effort:
   * the message is already saved.
   */
  private async notifyMessage(
    side: ThreadSide,
    target: MessagingTarget,
    actor: AuthenticatedUser,
    body: string,
  ) {
    try {
      const excerpt = body.slice(0, NOTIFICATION_BODY_CHARS);
      const organizationId = Number(target.organization_id);
      if (side === 'edstellar') {
        const userIds =
          target.requested_by !== null && target.requester_active
            ? [target.requested_by]
            : await this.notifications.adminsOf(organizationId);
        await this.notifications.notify({
          userIds,
          organizationId,
          type: 'service_request_message',
          title: `Edstellar wrote about ${target.ref_no}`,
          body: excerpt,
          link: `/admin/services?request=${target.id}`,
          subjectType: 'service_request',
          subjectId: target.id,
          actorName: 'Edstellar',
        });
      } else {
        await this.notifications.notifyPlatform({
          type: 'service_request_org_message',
          title: `${target.organization_name} wrote about ${target.ref_no}`,
          body: excerpt,
          link: `/platform/services?request=${target.id}`,
          subjectType: 'service_request',
          subjectId: target.id,
          actorName: actorLabel(actor),
        });
      }
    } catch {
      /* the message is saved, a missing prompt must not fail the call */
    }
  }

  /**
   * snake_case, like every other response (§8.1). Every read of a request is
   * raw SQL that already names its columns in snake_case, so this only adds
   * the derived fields.
   */
  private shape(row: ServiceRequestDetailRow) {
    return withClosed({
      ...row,
      courses: Array.isArray(row.courses) ? row.courses : [],
    });
  }

  /**
   * File a request.
   *
   * Everything identifying is taken from the VERIFIED TOKEN, never the body:
   * the organization, the user id, and the name and email the request is
   * signed with. A body carrying its own `contact_email` would let an admin
   * file a request in a colleague's name — and this is the one feature whose
   * output leaves the building, so the name on it has to be the real one
   * (§5.3).
   */
  async create(
    scope: OrgScope,
    actor: AuthenticatedUser,
    dto: CreateServiceRequestDto,
  ) {
    const refNo = await this.repository.nextRefNo(scope, new Date().getFullYear());

    const request = await this.repository.create(scope, {
      refNo,
      service: dto.service,
      answers: dto.answers ?? {},
      timeline: dto.timeline ?? null,
      budget: dto.budget ?? null,
      requestedBy: actor.userId,
      contactName: actorLabel(actor),
      contactEmail: actor.email,
    });

    // Best-effort (§8.4) — a feed entry must never fail the request itself.
    void this.activity.record(scope, {
      type: 'service_requested',
      detail: `${dto.service} (${refNo})`,
      actor,
      subjectType: 'service_request',
      subjectId: request.id,
    });

    this.announce(scope, actor, request.id, refNo, {
      platformTitle: `${dto.service} — new request`,
      orgBody: `${dto.service}. Edstellar follows up within 2 business days.`,
    });

    return this.get(scope, request.id);
  }

  /**
   * File a request to train people on courses from the Edstellar list. The
   * courses are SNAPSHOTTED (name and category), so the request still reads
   * correctly after the list changes. The organization, requester and contact
   * email come from the token, never the body.
   */
  async createCourseRequest(
    scope: OrgScope,
    actor: AuthenticatedUser,
    dto: CreateCourseRequestDto,
    today: Date = new Date(),
  ) {
    this.checkSchedule(dto, today);

    const found = await this.repository.findActiveCoursesByPublicIds(
      dto.course_ids,
    );
    const byId = new Map(found.map((c) => [c.public_id, c]));
    const missing = dto.course_ids.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      // An array message is what the filter groups under `errors.course_ids`.
      throw new UnprocessableEntityException({
        message: [
          `course_ids contains courses that are unknown or no longer offered: ${missing.join(', ')}`,
        ],
      });
    }
    const courses = dto.course_ids.map((id) => {
      const c = byId.get(id)!;
      return { public_id: c.public_id, name: c.name, category: c.category };
    });

    const onsite = dto.delivery_mode === 'onsite';
    const training = {
      participants: dto.participants,
      participant_level: dto.participant_level ?? null,
      delivery_mode: dto.delivery_mode,
      city: onsite ? (dto.city ?? null) : null,
      preferred_start_month: dto.preferred_start_month ?? null,
      start_date: dto.start_date ?? null,
      end_date: dto.end_date ?? null,
      duration: dto.duration ?? null,
      duration_note: dto.duration === 'custom' ? (dto.duration_note ?? null) : null,
      contact_name: dto.contact_name ?? null,
      contact_phone: dto.contact_phone ?? null,
      notes: dto.notes ?? null,
    };

    const refNo = await this.repository.nextRefNo(scope, today.getUTCFullYear());
    const request = await this.repository.create(scope, {
      refNo,
      service: COURSE_TRAINING_SERVICE,
      kind: 'course_training',
      answers: {},
      courses,
      training,
      timeline: dto.preferred_start_month ?? dto.start_date ?? null,
      budget: null,
      requestedBy: actor.userId,
      contactName: actorLabel(actor),
      contactEmail: actor.email,
    });

    const count = courses.length;
    const label = `${count} ${count === 1 ? 'course' : 'courses'}`;

    void this.activity.record(scope, {
      type: 'service_requested',
      detail: `${COURSE_TRAINING_SERVICE}: ${label} (${refNo})`,
      actor,
      subjectType: 'service_request',
      subjectId: request.id,
    });

    this.announce(scope, actor, request.id, refNo, {
      platformTitle: `${COURSE_TRAINING_SERVICE}: ${label}, new request`,
      orgBody: `${COURSE_TRAINING_SERVICE}, ${label}. Edstellar follows up within 2 business days.`,
    });

    return this.get(scope, request.id);
  }

  /** Shape rules the DTO cannot express across fields. */
  private checkSchedule(dto: CreateCourseRequestDto, today: Date) {
    const hasMonth = dto.preferred_start_month !== undefined;
    const hasStart = dto.start_date !== undefined;
    if (hasMonth === hasStart) {
      throw new BadRequestException(
        'preferred_start_month or start_date: send exactly one',
      );
    }
    if (dto.end_date !== undefined && !hasStart) {
      throw new BadRequestException('end_date needs a start_date');
    }

    const thisDay = localDay(today);
    const thisMonth = thisDay.slice(0, 7);
    if (hasMonth && dto.preferred_start_month! < thisMonth) {
      throw new UnprocessableEntityException(
        'preferred_start_month must not be in the past',
      );
    }
    if (hasStart && dto.start_date! < thisDay) {
      throw new UnprocessableEntityException('start_date must not be in the past');
    }
    if (dto.end_date !== undefined && dto.end_date < dto.start_date!) {
      throw new UnprocessableEntityException(
        'end_date must not be before start_date',
      );
    }
  }

  /**
   * Both sides get told, and they are told different things.
   *
   * Edstellar needs to act on it, so their notification points at the
   * platform queue. The tenant's other admins need to know it went — this
   * is the one feature whose output leaves the building (§10.14), and a
   * colleague opening a commercial conversation on the organization's
   * behalf is worth surfacing rather than burying in a list.
   */
  private announce(
    scope: OrgScope,
    actor: AuthenticatedUser,
    requestId: number,
    refNo: string,
    text: { platformTitle: string; orgBody: string },
  ) {
    void this.notifications.notifyPlatform({
      type: 'service_requested',
      title: text.platformTitle,
      body: `${actorLabel(actor)} raised ${refNo}. Open the queue to respond.`,
      link: `/platform/services?request=${requestId}`,
      subjectType: 'service_request',
      subjectId: requestId,
      actorName: actorLabel(actor),
    });

    void (async () => {
      void this.notifications.notify({
        userIds: await this.notifications.adminsOf(scope.organizationId),
        organizationId: scope.organizationId,
        type: 'service_requested',
        title: `Service request ${refNo} sent to Edstellar`,
        body: text.orgBody,
        link: `/admin/services?request=${requestId}`,
        subjectType: 'service_request',
        subjectId: requestId,
        actorName: actorLabel(actor),
        exceptUserId: actor.userId,
      });
    })().catch(() => undefined);
  }
}
