import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import {
  EXTENSION_CODES,
  isRealIsoDate,
  longDate,
  type ExtensionStatus,
} from '@/common/due-date-extensions';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { ActivityService } from '@/modules/activity/activity.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';

import {
  DueDateExtensionsRepository,
  type AdminRow,
} from './due-date-extensions.repository';
import type { DecideExtensionDto, ListExtensionRequestsQueryDto } from './dto/due-date-extension.dto';
import { OverdueLockService } from './overdue-lock.service';

/**
 * "Ask for more time" on a course locked by its due date, and the Admin's answer.
 * Refusals carry a stable `code` the client branches on.
 */
@Injectable()
export class DueDateExtensionsService {
  constructor(
    private readonly repository: DueDateExtensionsRepository,
    private readonly lock: OverdueLockService,
    private readonly notifications: NotificationsService,
    private readonly activity: ActivityService,
  ) {}

  async request(scope: OrgScope, user: AuthenticatedUser, courseId: number, reason: string) {
    const state = await this.lock.lockState(scope, user.userId, courseId);
    if (!state) throw new NotFoundException('Course not found');
    if (!state.locked) {
      throw new UnprocessableEntityException({
        message: 'This course is not locked, so it does not need more time.',
        code: EXTENSION_CODES.notLocked,
      });
    }
    const result = await this.repository.createRequest(scope, {
      assignmentId: state.assignment_id,
      userId: user.userId,
      courseId,
      reason,
      dueDate: state.stored_due_date ? state.stored_due_date.slice(0, 10) : null,
    });
    if (result.kind === 'pending') {
      throw new ConflictException({
        message: 'You already asked for more time on this course. Your L&D team will answer it.',
        code: EXTENSION_CODES.alreadyPending,
      });
    }
    if (result.kind === 'limit') {
      throw new UnprocessableEntityException({
        message: 'You have used both requests for more time. Contact your L&D team.',
        code: EXTENSION_CODES.limitReached,
      });
    }

    const detail = await this.lock.detailFor(scope, user.userId, courseId);
    const courseName = await this.courseName(scope, result.id);
    const learnerName = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || 'A learner';

    void this.notifyAdmins(scope, user.userId, {
      title: `${learnerName} asked for more time on ${courseName}`,
      body: reason,
      courseId,
      courseName,
    });
    void this.activity.record(scope, {
      type: 'due_date_extension_requested',
      title: `Asked for more time on "${courseName}"`,
      actor: { userId: user.userId, firstName: user.firstName, lastName: user.lastName },
      subjectType: 'course',
      subjectId: courseId,
    });

    return { extension: detail.extension };
  }

  async list(scope: OrgScope, query: ListExtensionRequestsQueryDto) {
    const limit = Math.min(query.limit ?? 50, 100);
    const offset = query.offset ?? 0;
    const [requests, counts] = await Promise.all([
      this.repository.listForAdmin(scope, { status: query.status, limit, offset }),
      this.repository.statusCounts(scope),
    ]);
    const total = query.status
      ? counts[query.status]
      : counts.pending + counts.approved + counts.declined;
    return { requests, total, counts, limit, offset };
  }

  async decide(scope: OrgScope, admin: AuthenticatedUser, id: number, dto: DecideExtensionDto) {
    const row = await this.repository.findForDecision(scope, id);
    if (!row) throw new NotFoundException('Request not found');
    if (row.status !== 'pending') throw this.alreadyDecided();

    const note = dto.note ?? null;
    const learnerName = `${row.learner_first_name ?? ''} ${row.learner_last_name ?? ''}`.trim();
    const link = `/my-courses/${row.course_public_id ?? row.course_id}`;
    const actor = { userId: admin.userId, firstName: admin.firstName, lastName: admin.lastName };

    if (dto.approve) {
      if (!dto.due_date) {
        throw new UnprocessableEntityException({
          message: 'due_date: choose the new due date',
          errors: { due_date: ['choose the new due date'] },
        });
      }
      if (!isRealIsoDate(dto.due_date) || dto.due_date <= row.today) {
        throw new UnprocessableEntityException({
          message: 'The new due date must be after today.',
          code: EXTENSION_CODES.dateNotInFuture,
        });
      }
      const ok = await this.repository.approve(scope, {
        id,
        assignmentId: row.assignment_id,
        decidedBy: admin.userId,
        newDueDate: dto.due_date,
        note,
      });
      if (!ok) throw this.alreadyDecided();

      const old = row.current_due_date ? longDate(row.current_due_date) : 'no date';
      const next = longDate(dto.due_date);
      void this.notifications.notify({
        userIds: [row.user_id],
        organizationId: scope.organizationId,
        type: 'due_extension_approved',
        title: `More time granted on ${row.course_name}`,
        body: note ?? `Your new due date is ${next}. The course is open again.`,
        link,
        subjectType: 'course',
        subjectId: row.course_id,
        subjectName: row.course_name,
        facts: [{ label: 'New due date', value: next }],
      });
      void this.activity.record(scope, {
        type: 'due_date_extension_approved',
        title: `Gave ${learnerName} more time on "${row.course_name}": due date moved from ${old} to ${next}`,
        actor,
        subjectType: 'course',
        subjectId: row.course_id,
      });
    } else {
      const ok = await this.repository.decline(scope, { id, decidedBy: admin.userId, note });
      if (!ok) throw this.alreadyDecided();
      void this.notifications.notify({
        userIds: [row.user_id],
        organizationId: scope.organizationId,
        type: 'due_extension_declined',
        title: `More time not granted on ${row.course_name}`,
        body: note ?? 'Your L&D team did not extend the due date. Contact them if you have questions.',
        link,
        subjectType: 'course',
        subjectId: row.course_id,
        subjectName: row.course_name,
      });
      void this.activity.record(scope, {
        type: 'due_date_extension_declined',
        title: `Declined more time for ${learnerName} on "${row.course_name}"`,
        actor,
        subjectType: 'course',
        subjectId: row.course_id,
      });
    }

    const request = (await this.repository.findAdminRow(scope, id)) as AdminRow;
    return { request };
  }

  private alreadyDecided() {
    return new ConflictException({
      message: 'This request has already been answered.',
      code: EXTENSION_CODES.alreadyDecided,
    });
  }

  private async courseName(scope: OrgScope, requestId: number): Promise<string> {
    const row = await this.repository.findForDecision(scope, requestId);
    return row?.course_name ?? 'a course';
  }

  private async notifyAdmins(
    scope: OrgScope,
    learnerId: number,
    input: { title: string; body: string; courseId: number; courseName: string },
  ) {
    const admins = await this.notifications.adminsWithPermission(
      scope.organizationId,
      'assign_learning',
    );
    if (admins.length === 0) return;
    await this.notifications.notify({
      userIds: admins,
      organizationId: scope.organizationId,
      type: 'due_extension_requested',
      title: input.title,
      body: input.body,
      link: '/admin/assign-learning#more-time',
      subjectType: 'course',
      subjectId: input.courseId,
      subjectName: input.courseName,
      exceptUserId: learnerId,
    });
  }
}

export type { ExtensionStatus };
