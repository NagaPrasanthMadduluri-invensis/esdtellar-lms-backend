import { ForbiddenException, Injectable } from '@nestjs/common';

import {
  EXTENSION_CODES,
  extensionSummary,
  longDate,
  type ExtensionStatus,
  type ExtensionSummary,
} from '@/common/due-date-extensions';
import type { OrgScope } from '@/database/org-scope';

import {
  OverdueLockRepository,
  type ExtensionRequestRow,
} from './overdue-lock.repository';

export interface ExtensionRequestView {
  id: number;
  status: ExtensionStatus;
  reason: string;
  requestedAt: string;
  decidedAt: string | null;
  newDueDate: string | null;
  note: string | null;
}

export interface ExtensionDetail extends ExtensionSummary {
  requests: ExtensionRequestView[];
}

/**
 * Pure: the summary and the history for an assignment, from its request rows
 * (newest first). `canRequest` = locked, nothing pending, a request left.
 */
export function summarize(locked: boolean, rows: ExtensionRequestRow[]): ExtensionDetail {
  const summary = extensionSummary({
    locked,
    used: rows.length,
    pending: rows.some((r) => r.status === 'pending'),
    latestStatus: rows[0]?.status ?? null,
  });
  return {
    ...summary,
    requests: rows.map((r) => ({
      id: r.id,
      status: r.status as ExtensionStatus,
      reason: r.reason,
      requestedAt: r.created_at,
      decidedAt: r.decided_at,
      newDueDate: r.new_due_date,
      note: r.decision_note,
    })),
  };
}

/**
 * "May this learner progress this course right now?" — the due-date half.
 *
 * Its own tiny provider with no dependency but the database, like
 * `JourneyGateService`, so Learner, Media, Scorm and Assessments can all
 * import it without a module cycle. The enforcement lives here, not in the
 * UI: a greyed button with nothing behind it leaves the write one request away.
 *
 * No assignment, or no stored due date, means not locked (L3).
 */
@Injectable()
export class OverdueLockService {
  constructor(private readonly repository: OverdueLockRepository) {}

  /** 403 `COURSE_LOCKED_OVERDUE` when the course is locked; otherwise returns. */
  async assertNotLocked(scope: OrgScope, userId: number, courseId: number): Promise<void> {
    const state = await this.repository.lockState(scope, userId, courseId);
    if (!state?.locked) return;
    const due = state.stored_due_date ? longDate(state.stored_due_date) : 'its due date';
    throw new ForbiddenException({
      message:
        `This course passed its due date on ${due}. ` +
        'Ask for more time from the course page to continue.',
      code: EXTENSION_CODES.locked,
    });
  }

  /** Lock state, stored date and request history for the course page. */
  async detailFor(
    scope: OrgScope,
    userId: number,
    courseId: number,
  ): Promise<{ locked: boolean; storedDueDate: string | null; extension: ExtensionDetail }> {
    const state = await this.repository.lockState(scope, userId, courseId);
    if (!state) {
      return { locked: false, storedDueDate: null, extension: summarize(false, []) };
    }
    const rows = await this.repository.requestsForAssignment(scope, state.assignment_id);
    const stored = (state.stored_due_date ?? '').slice(0, 10);
    return {
      locked: Boolean(state.locked),
      storedDueDate: stored || null,
      extension: summarize(Boolean(state.locked), rows),
    };
  }

  /** For the request flow: the raw state, so it can pick the right refusal. */
  lockState(scope: OrgScope, userId: number, courseId: number) {
    return this.repository.lockState(scope, userId, courseId);
  }

  requestsFor(scope: OrgScope, assignmentId: number) {
    return this.repository.requestsForAssignment(scope, assignmentId);
  }
}
