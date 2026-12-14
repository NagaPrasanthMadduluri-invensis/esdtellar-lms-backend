import { localDay } from '@/tz';
import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { BadgesService } from '@/modules/badges/badges.service';
import { ConfigService } from '@nestjs/config';

import type { OrgScope } from '@/database/org-scope';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import { DATA_REQUEST_STATUSES } from '@/common/data-requests';
import {
  CURRENT_PRIVACY_VERSION,
  PRIVACY_POLICY_URL,
  isConsentRequired,
} from '@/common/consent';
import { actorLabel } from '@/common/notifications';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import {
  ConsentLogService,
  type RequestMeta,
} from '@/modules/consent/consent-log.service';

import { MyDataRepository } from './my-data.repository';
import type {
  CreateDataRequestDto,
  ResolveDataRequestDto,
} from './dto/data-request.dto';

const DEFAULT_LIMIT = 50;

/** Human labels for the request type, used in notification copy. */
const TYPE_LABEL: Record<string, string> = {
  correction: 'correction',
  deletion: 'deletion',
  withdrawal: 'consent withdrawal',
};

/** What the person is asking for, as a verb phrase, for the email bodies. */
const ACTION_PHRASE: Record<string, string> = {
  correction: 'correct their personal data',
  deletion: 'delete their personal data',
  withdrawal: 'withdraw their consent to the processing of their personal data',
};

/**
 * "My Data" self-service (0056) — PDPA Access, Portability and the request side
 * of Correction and Deletion.
 *
 * The export is strictly the caller's own data (every repository read is keyed
 * by their `user_id`), assembled into one machine-readable document. Correction
 * and deletion are LOGGED requests an admin actions, never executed here.
 */
@Injectable()
export class MyDataService {
  private readonly clientOrigin: string;

  constructor(
    private readonly repository: MyDataRepository,
    /** Best-effort (§8.4) — notify never throws, every call is voided. */
    private readonly notifications: NotificationsService,
    /** Withdrawal requests are also consent-log events (0065). */
    private readonly consentLog: ConsentLogService,
    config: ConfigService,
    /**
     * Badges are persisted when earned, some only on the next sync (a points
     * badge, a path milestone). Syncing before counting makes My data's badge
     * count the one Achievements shows: catalogue, milestone and every
     * learning path badge (learner audit 2026-12-14).
     */
    @Optional() private readonly badges?: BadgesService,
  ) {
    // The canonical public UI origin, for building an absolute privacy link in
    // the email (body text is not auto-linked, so a relative path is useless).
    this.clientOrigin = config.get<string>('clientOrigin') ?? '';
  }

  /* ── The subject's own view ───────────────────────────────────────────── */

  /**
   * A readable summary for the screen: who the record is about, and how many
   * rows exist in each category. The full content comes from `exportAll`.
   */
  async summary(userId: number, learnerScope?: OrgScope) {
    if (learnerScope && this.badges) await this.badges.syncForBestEffort(learnerScope, userId);
    const [profile, counts] = await Promise.all([
      this.repository.profile(userId),
      this.repository.counts(userId),
    ]);
    if (!profile) throw new NotFoundException('User not found');

    return {
      subject: {
        id: profile.id,
        name: `${String(profile.first_name ?? '')} ${String(profile.last_name ?? '')}`.trim(),
        email: profile.email,
        organization_name: profile.organization_name,
      },
      counts,
      /*
       * Two high-volume telemetry logs are deliberately NOT in the export — the
       * SCORM data-model delta log and the audit log — the same reasoning §10.32
       * gives for leaving them out of the audit page: one row per keystroke
       * would bury everything a person can actually read. Stated here so the
       * export never quietly omits a category without saying so.
       */
      note:
        'This is everything the platform holds about you, except two internal ' +
        'activity logs kept for security and fine-grained SCORM telemetry, ' +
        'which are available on request to your administrator.',
    };
  }

  /**
   * The person's privacy record (0065): which notice version they acknowledged
   * and when, whether a newer one is waiting, and the consent log itself.
   */
  async consentRecord(userId: number) {
    const [profile, events] = await Promise.all([
      this.repository.profile(userId),
      this.consentLog.history(userId),
    ]);
    if (!profile) throw new NotFoundException('User not found');
    const version = (profile.consent_version as string | null) ?? null;
    const at = (profile.consented_at as string | null) ?? null;
    return {
      notice: {
        current_version: CURRENT_PRIVACY_VERSION,
        acknowledged_version: version,
        acknowledged_at: at,
        up_to_date: !isConsentRequired(version, at),
      },
      events,
    };
  }

  /** The full machine-readable export (PDPA portability). */
  async exportAll(userId: number) {
    const profile = await this.repository.profile(userId);
    if (!profile) throw new NotFoundException('User not found');

    const [
      courseAssignments,
      lessonCompletions,
      videoProgress,
      assessmentAttempts,
      assessmentAnswers,
      scormAssignments,
      scormTracking,
      scormAttempts,
      courseCompletions,
      certificates,
      journeyEnrollments,
      badges,
      externalCertifications,
      progressShares,
      tutorMessages,
      lessonNotes,
      savedCourses,
      externalLearning,
      communityReports,
      sessionRoster,
      sessionWaitlist,
      sessionAttendance,
      sessionFeedback,
      courseFeedback,
      communityPosts,
      communityReplies,
      communityReactions,
      directMessages,
      notifications,
      emails,
      emailPreferences,
      consentEvents,
    ] = await Promise.all([
      this.repository.courseAssignments(userId),
      this.repository.lessonCompletions(userId),
      this.repository.videoProgress(userId),
      this.repository.assessmentAttempts(userId),
      this.repository.assessmentAnswers(userId),
      this.repository.scormAssignments(userId),
      this.repository.scormTracking(userId),
      this.repository.scormAttempts(userId),
      this.repository.courseCompletions(userId),
      this.repository.certificates(userId),
      this.repository.journeyEnrollments(userId),
      this.repository.badges(userId),
      this.repository.externalCertifications(userId),
      this.repository.progressShares(userId),
      this.repository.tutorMessages(userId),
      this.repository.lessonNotes(userId),
      this.repository.savedCourses(userId),
      this.repository.externalLearning(userId),
      this.repository.communityReports(userId),
      this.repository.sessionRoster(userId),
      this.repository.sessionWaitlist(userId),
      this.repository.sessionAttendance(userId),
      this.repository.sessionFeedback(userId),
      this.repository.courseFeedback(userId),
      this.repository.communityPosts(userId),
      this.repository.communityReplies(userId),
      this.repository.communityReactions(userId),
      this.repository.directMessages(userId),
      this.repository.notifications(userId),
      this.repository.emails(userId),
      this.repository.emailPreferences(userId),
      this.consentLog.history(userId),
    ]);

    return {
      export_version: 1,
      generated_at: new Date().toISOString(),
      subject: {
        id: profile.id,
        name: `${String(profile.first_name ?? '')} ${String(profile.last_name ?? '')}`.trim(),
        email: profile.email,
        organization_name: profile.organization_name,
      },
      account: profile,
      learning: {
        course_assignments: courseAssignments,
        lesson_completions: lessonCompletions,
        video_progress: videoProgress,
        assessment_attempts: assessmentAttempts,
        assessment_answers: assessmentAnswers,
        scorm_assignments: scormAssignments,
        scorm_tracking: scormTracking,
        scorm_attempts: scormAttempts,
        course_completions: courseCompletions,
        certificates,
        journey_enrollments: journeyEnrollments,
        badges,
        external_certifications: externalCertifications,
        progress_shares: progressShares,
        ai_tutor_messages: tutorMessages,
        lesson_notes: lessonNotes,
        saved_courses: savedCourses,
        external_learning: externalLearning,
      },
      sessions: {
        roster: sessionRoster,
        waitlist: sessionWaitlist,
        attendance: sessionAttendance,
      },
      feedback: {
        session_feedback: sessionFeedback,
        course_feedback: courseFeedback,
      },
      community: {
        posts: communityPosts,
        replies: communityReplies,
        reactions: communityReactions,
        reports: communityReports,
      },
      communications: {
        direct_messages: directMessages,
        notifications,
        emails,
        email_preferences: emailPreferences,
      },
      privacy: {
        consent_events: consentEvents,
      },
    };
  }

  /** A download filename unique to the person and the moment. */
  exportFilename(profile: { email?: unknown }, userId: number): string {
    const date = localDay();
    const who =
      typeof profile.email === 'string'
        ? profile.email.split('@')[0].replace(/[^a-z0-9]+/gi, '-')
        : `user-${userId}`;
    return `my-data-${who}-${date}.json`;
  }

  /* ── Requests (the subject files; an admin actions) ───────────────────── */

  async createRequest(
    userId: number,
    organizationId: number,
    actor: AuthenticatedUser,
    dto: CreateDataRequestDto,
    meta?: RequestMeta,
  ) {
    const created = await this.repository.createRequest({
      organizationId,
      userId,
      type: dto.type,
      details: dto.details ?? null,
    });

    if (dto.type === 'withdrawal') {
      await this.consentLog.record({
        userId,
        event: 'withdrawal_requested',
        details: { data_request_id: created.id },
        source: 'my_data',
        meta,
      });
    }

    // Alert the org's admins, and confirm to the subject. Best-effort (§8.4).
    void this.notifyOnCreate(userId, organizationId, actor, dto);

    return { request: this.shapeRequest(created) };
  }

  /**
   * Tell the organization's admins a request landed, and confirm to the person
   * who filed it. Both are transactional emails + bell (the catalogue decides),
   * and both are best-effort — a notification failure must not fail the request.
   */
  private async notifyOnCreate(
    userId: number,
    organizationId: number,
    actor: AuthenticatedUser,
    dto: CreateDataRequestDto,
  ): Promise<void> {
    const typeLabel = TYPE_LABEL[dto.type] ?? dto.type;
    const action = ACTION_PHRASE[dto.type] ?? 'act on their personal data';
    const name = actorLabel(actor);

    // Department is not on the token; read it for the admin's facts panel.
    const profile = await this.repository.profile(userId).catch(() => null);
    const department =
      (profile?.department as string | null | undefined) ?? null;
    const email = actor.email ?? (profile?.email as string | undefined) ?? '';

    /* ── The admins ── */
    const adminIds = await this.notifications.adminsOf(organizationId);
    const adminFacts = [
      { label: 'Requested by', value: name },
      { label: 'Department', value: department || 'Not set' },
      { label: 'Request type', value: `Data ${typeLabel}` },
      { label: 'Email', value: email },
    ];
    const adminBody = [
      `${name} has raised a request to ${action} held in Spectra LMS.`,
      dto.details
        ? `In their words:\n"${dto.details}"`
        : 'They did not add any further detail.',
      `Please review this in the Data Requests queue and record the outcome. Under data-protection rules a request like this should be acknowledged and actioned within a reasonable time, and the person kept informed.`,
    ].join('\n\n');

    void this.notifications.notify({
      userIds: adminIds,
      organizationId,
      type: 'data_request_received',
      title: `Data ${typeLabel} request from ${name}`,
      subjectName: name,
      body: adminBody,
      facts: adminFacts,
      link: '/admin/data-requests',
      actorName: name,
      subjectType: 'data_request',
      // An admin filing about their own data should not be pinged as the
      // reviewer of their own request.
      exceptUserId: actor.userId,
    });

    /* ── The subject ── */
    const yourAction = action.replace(/\btheir\b/g, 'your');
    const learnerBody = [
      `We have received your request to ${yourAction}, and it is now with your organisation's administrator for review.`,
      ...(dto.type === 'withdrawal'
        ? [
            `Your optional choices, such as appearing on leaderboards and recognition emails, can be switched off straight away in My Profile without waiting for this review. Your core training records are kept by your organisation to run workplace training, so withdrawing from that part is their decision, and it may mean your account is closed.`,
          ]
        : []),
      `Why we hold your data: we process your personal information, such as your profile, learning activity, assessments, certificates and related records, to deliver training, track your progress and completions, issue certificates, and meet our legal and reporting obligations. We keep it only as long as it is needed for those purposes.`,
      `What happens next: an administrator will review your request and act on it, and you can check the status at any time on your My Data page. We will not change or remove anything without completing that review.`,
      `You can read more about how we handle your information in our Privacy Policy: ${this.clientOrigin}${PRIVACY_POLICY_URL}`,
    ].join('\n\n');

    void this.notifications.notify({
      userIds: [actor.userId],
      organizationId,
      type: 'data_request_submitted',
      title: `Your data ${typeLabel} request has been received`,
      body: learnerBody,
      facts: [
        { label: 'Request type', value: `Data ${typeLabel}` },
        { label: 'Status', value: 'Under review' },
      ],
      link: '/my-data',
      actorName: 'Spectra LMS',
      subjectType: 'data_request',
    });
  }

  async listMyRequests(userId: number, limit = DEFAULT_LIMIT, offset = 0) {
    const requests = await this.repository.listMine(userId, limit, offset);
    return { requests };
  }

  /* ── Admin queue ──────────────────────────────────────────────────────── */

  async listRequests(
    scope: OrgScope,
    filters: { status?: string; limit?: number; offset?: number },
  ) {
    const [requests, counts] = await Promise.all([
      this.repository.listForOrg(scope, {
        status: filters.status,
        limit: filters.limit ?? 100,
        offset: filters.offset ?? 0,
      }),
      this.repository.countsForOrg(scope),
    ]);

    const byStatus = Object.fromEntries(
      DATA_REQUEST_STATUSES.map((s) => [s, 0]),
    ) as Record<string, number>;
    let total = 0;
    for (const row of counts) {
      byStatus[row.status] = Number(row.n);
      total += Number(row.n);
    }

    return { requests, counts: { ...byStatus, total } };
  }

  async resolveRequest(
    scope: OrgScope,
    id: number,
    adminId: number,
    dto: ResolveDataRequestDto,
  ) {
    const existing = await this.repository.findByIdForOrg(scope, id);
    if (!existing) throw new NotFoundException('Request not found');

    const updated = await this.repository.resolve(id, {
      status: dto.status,
      adminNote: dto.admin_note ?? null,
      handledBy: adminId,
    });
    if (!updated) throw new NotFoundException('Request not found');

    /*
     * A withdrawal closing is part of the person's consent history. Logged on
     * the TRANSITION into resolved or rejected only, so re-saving a closed
     * request with a new note does not repeat the event.
     */
    if (
      existing.type === 'withdrawal' &&
      existing.status !== dto.status &&
      (dto.status === 'resolved' || dto.status === 'rejected')
    ) {
      await this.consentLog.record({
        userId: existing.userId,
        event:
          dto.status === 'resolved' ? 'withdrawal_resolved' : 'withdrawal_rejected',
        details: { data_request_id: id, handled_by: adminId },
        source: 'admin_data_requests',
        noticeVersion: null,
      });
    }

    return { request: this.shapeRequest(updated) };
  }

  private shapeRequest(row: {
    id: number;
    type: string;
    status: string;
    details: string | null;
    adminNote: string | null;
    handledBy: number | null;
    handledAt: string | null;
    createdAt: string;
    updatedAt: string;
  }) {
    return {
      id: row.id,
      type: row.type,
      status: row.status,
      details: row.details,
      admin_note: row.adminNote,
      handled_by: row.handledBy,
      handled_at: row.handledAt,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }
}
