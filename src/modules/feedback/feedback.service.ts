import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import {
  FEEDBACK_ELIGIBLE_ATTENDANCE,
  MIN_RESPONSES_FOR_AVERAGE,
} from '@/common/feedback';
import { type OrgScope } from '@/database/org-scope';
import { formatSessionDates } from '@/common/session-schedule';
import { NotificationsService } from '@/modules/notifications/notifications.service';

import { FeedbackRepository } from './feedback.repository';
import { SubmitFeedbackDto } from './dto/feedback.dto';

/** pg hands `numeric` back as a STRING (§10.17). Convert once, here. */
function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const ELIGIBLE: readonly string[] = FEEDBACK_ELIGIBLE_ATTENDANCE;

@Injectable()
export class FeedbackService {
  constructor(
    private readonly repository: FeedbackRepository,
    private readonly notifications: NotificationsService,
  ) {}

  /* ── Learner ─────────────────────────────────────────────────────────── */

  /**
   * Every completed session this learner attended, and what they said about
   * each — the list behind "Give feedback".
   *
   * Only sessions they were marked present, late or partial for appear. That
   * is the same set that credited them for the training (§10.7), reused
   * rather than redefined.
   */
  async listForLearner(scope: OrgScope, userId: number) {
    const rows = await this.repository.pendingForLearner(scope, userId);
    const sessions = rows.map((r) => ({
      session_id: Number(r.session_id),
      title: r.title,
      date: r.date,
      start_time: r.start_time,
      end_time: r.end_time,
      session_type: r.session_type,
      trainer_name: r.trainer_name ?? null,
      attendance: r.attendance,
      submitted: r.feedback_id !== null && r.feedback_id !== undefined,
      feedback: r.feedback_id
        ? {
            rating_content: Number(r.rating_content),
            rating_trainer: Number(r.rating_trainer),
            rating_delivery: Number(r.rating_delivery),
            comment: r.comment ?? null,
            submitted_at: r.submitted_at,
          }
        : null,
    }));

    return {
      sessions,
      pending_count: sessions.filter((s) => !s.submitted).length,
    };
  }

  /**
   * Record one learner's rating.
   *
   * Three refusals, each stated to the caller rather than silently ignored:
   * a session that is not theirs (404, not 403 — they must not learn it
   * exists), one they did not attend, and one that has not finished.
   */
  async submit(
    scope: OrgScope,
    sessionId: number,
    user: { userId: number; firstName?: string; lastName?: string },
    dto: SubmitFeedbackDto,
  ) {
    const row = await this.repository.eligibility(scope, sessionId, user.userId);
    if (!row) throw new NotFoundException('Session not found');

    if (!row.attended || !ELIGIBLE.includes(row.attended)) {
      throw new UnprocessableEntityException(
        row.attended
          ? `Feedback is open to learners who attended. Your attendance is recorded as "${row.attended}".`
          : 'Feedback is open to learners who attended this session. Your attendance has not been marked yet.',
      );
    }

    if (row.status !== 'completed') {
      throw new UnprocessableEntityException(
        'This session is not finished yet. Feedback opens once the trainer marks it completed.',
      );
    }

    // Was there already a row? Decides whether the trainer hears about it —
    // editing your own answer is not news, and a trainer whose bell rings on
    // every edit learns to ignore it (§10.18).
    const wasUpdate = await this.repository.exists(sessionId, user.userId);

    const saved = await this.repository.create({
      organizationId: scope.organizationId,
      sessionId,
      userId: user.userId,
      ratingContent: dto.rating_content,
      ratingTrainer: dto.rating_trainer,
      ratingDelivery: dto.rating_delivery,
      comment: dto.comment ?? null,
    });

    if (!wasUpdate) await this.announce(scope, sessionId, row.title);

    return { feedback: saved, updated: wasUpdate };
  }

  /**
   * Tell the trainer a response landed — WITHOUT naming the author.
   *
   * `actorName` is deliberately left null and the body names no one. Every
   * other notification in this product carries who caused it; this is the one
   * that must not, because the notification would otherwise undo the
   * anonymity the form promised. Best-effort like every notify (§8.4).
   */
  private async announce(scope: OrgScope, sessionId: number, title: string) {
    const trainerIds = await this.repository.trainerIdsFor(scope, sessionId);
    if (trainerIds.length === 0) return;

    void this.notifications.notify({
      organizationId: scope.organizationId,
      userIds: trainerIds,
      type: 'session_feedback_received',
      title: 'New session feedback',
      body: `Someone who attended "${title}" has rated it.`,
      link: '/trainer/feedback',
      subjectType: 'session',
      subjectId: sessionId,
      // No actorName: see the docblock. Anonymous means anonymous.
    });
  }

  /* ── Trainer ─────────────────────────────────────────────────────────── */

  /**
   * The trainer's Feedback page: per-session averages plus the responses.
   *
   * Two queries for the whole page, not two per session (§7.1).
   *
   * A session with fewer than `MIN_RESPONSES_FOR_AVERAGE` responses reports
   * its averages as null and says how many it has. One 2/5 rendered as "2.0
   * average" invites a conclusion three more responses might reverse — the
   * same refusal the analytics trends make with `sufficient: false` (§10.12).
   */
  async overviewForTrainer(
    scope: OrgScope,
    trainerUserId: number,
    query: { session_id?: number; limit?: number; offset?: number },
  ) {
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    const sessionId = query.session_id ?? null;

    const [summaryRows, responseRows, total, completedSessions] =
      await Promise.all([
        this.repository.summaryForTrainer(scope, trainerUserId),
        this.repository.listForTrainer(
          scope,
          trainerUserId,
          sessionId,
          limit,
          offset,
        ),
        this.repository.countForTrainer(scope, trainerUserId, sessionId),
        this.repository.completedSessionCount(scope, trainerUserId),
      ]);

    const sessions = summaryRows.map((r) => {
      const responses = Number(r.responses ?? 0);
      const enough = responses >= MIN_RESPONSES_FOR_AVERAGE;
      return {
        session_id: Number(r.session_id),
        title: r.title,
        date: r.date,
        session_type: r.session_type,
        course_name: r.course_name ?? null,
        eligible: Number(r.eligible ?? 0),
        responses,
        // Withheld, not zero. "Too few to average" and "averaged badly" are
        // different facts and must not render the same.
        sufficient: enough,
        avg_content: enough ? num(r.avg_content) : null,
        avg_trainer: enough ? num(r.avg_trainer) : null,
        avg_delivery: enough ? num(r.avg_delivery) : null,
        latest_at: r.latest_at ?? null,
      };
    });

    const responded = sessions.filter((s) => s.responses > 0);
    const totalResponses = sessions.reduce((sum, s) => sum + s.responses, 0);
    const totalEligible = sessions.reduce((sum, s) => sum + s.eligible, 0);

    // The headline averages are computed over SESSIONS that have enough
    // responses, not over every row, so one heavily-answered session cannot
    // drown out five quiet ones — and so the number agrees with the cards
    // beneath it, which is the rule §10.3.1.8 records for KPI tiles.
    const scored = sessions.filter((s) => s.sufficient);
    const mean = (pick: (s: (typeof scored)[number]) => number | null) => {
      const values = scored.map(pick).filter((v): v is number => v !== null);
      if (values.length === 0) return null;
      return (
        Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) /
        100
      );
    };

    return {
      summary: {
        completed_sessions: completedSessions,
        sessions_with_feedback: responded.length,
        total_responses: totalResponses,
        eligible_learners: totalEligible,
        response_rate:
          totalEligible > 0
            ? Math.round((totalResponses / totalEligible) * 100)
            : null,
        avg_content: mean((s) => s.avg_content),
        avg_trainer: mean((s) => s.avg_trainer),
        avg_delivery: mean((s) => s.avg_delivery),
        min_responses_for_average: MIN_RESPONSES_FOR_AVERAGE,
      },
      sessions,
      responses: responseRows.map((r) => ({
        id: Number(r.id),
        session_id: Number(r.session_id),
        session_title: r.session_title,
        session_date: r.session_date,
        rating_content: Number(r.rating_content),
        rating_trainer: Number(r.rating_trainer),
        rating_delivery: Number(r.rating_delivery),
        comment: r.comment ?? null,
        created_at: r.created_at,
      })),
      total,
      limit,
      offset,
      has_more: offset + responseRows.length < total,
    };
  }

  /** For the `feedback_hero` badge, which counted zero until this existed. */
  async countByUser(userId: number) {
    return this.repository.countByUser(userId);
  }

  /* ── Asking for it, and the admin's read (2026-11-27) ─────────────────── */

  /**
   * Ask everyone a completed session credited, and who has not rated it, for
   * their feedback: one bell notification and one email each
   * (`session_feedback_requested`), once per person per session however many
   * times the session is completed or its attendance corrected. Called by
   * `SessionsService` whenever it credits a completed session. Best-effort
   * (§8.4): returns how many were asked, 0 on any failure.
   */
  async requestForSession(scope: OrgScope, sessionId: number): Promise<{ requested: number }> {
    try {
      const [userIds, session] = await Promise.all([
        this.repository.feedbackRequestCandidates(scope, sessionId),
        this.repository.sessionFacts(scope, sessionId),
      ]);
      if (userIds.length === 0 || !session) return { requested: 0 };
      const dates = session.dates ? session.dates.split(',') : session.date ? [session.date] : [];
      const facts: Array<{ label: string; value: string }> = [{ label: 'Session', value: session.title }];
      if (dates.length) facts.push({ label: dates.length === 1 ? 'Date' : 'Dates', value: formatSessionDates(dates) });
      if (session.trainer) facts.push({ label: 'Trainer', value: session.trainer });
      facts.push({ label: 'Takes', value: 'About a minute: three ratings and an optional comment' });
      void this.notifications.notify({
        organizationId: scope.organizationId,
        userIds,
        type: 'session_feedback_requested',
        title: `How was "${session.title}"?`,
        subjectName: session.title,
        body:
          `"${session.title}" is complete. Rate the content, the trainer and the delivery `
          + 'from Surveys & feedback. Your trainer sees the ratings but never your name.',
        facts,
        link: '/surveys',
        subjectType: 'session',
        subjectId: sessionId,
        actorName: 'Your L&D team',
      });
      return { requested: userIds.length };
    } catch {
      return { requested: 0 };
    }
  }

  /**
   * Every session response for the admin's Surveys & feedback page, named,
   * with the averages over the same filter and the sessions that have any.
   */
  async listForAdmin(scope: OrgScope, filters: { sessionId?: number; limit: number; offset: number }) {
    const [rows, summary, sessions] = await Promise.all([
      this.repository.listForAdmin(scope, filters),
      this.repository.summaryForAdmin(scope, filters),
      this.repository.sessionsWithFeedback(scope),
    ]);
    const content = num(summary?.content);
    const trainer = num(summary?.trainer);
    const delivery = num(summary?.delivery);
    const total = Number(summary?.total ?? 0);
    return {
      responses: rows.map((r) => {
        const ratings = {
          content: Number(r.rating_content),
          trainer: Number(r.rating_trainer),
          delivery: Number(r.rating_delivery),
        };
        return {
          id: Number(r.id),
          session_id: Number(r.session_id),
          session_title: r.session_title,
          session_date: r.session_date,
          trainer: r.trainer,
          user_id: Number(r.user_id),
          learner_name: r.learner_name || r.learner_email,
          learner_email: r.learner_email,
          department: r.department,
          ratings,
          average: Math.round(((ratings.content + ratings.trainer + ratings.delivery) / 3) * 10) / 10,
          comment: r.comment ?? null,
          submitted_at: isoTime(r.created_at),
        };
      }),
      total,
      summary: {
        count: total,
        content,
        trainer,
        delivery,
        overall: content === null || trainer === null || delivery === null
          ? null
          : Math.round(((content + trainer + delivery) / 3) * 10) / 10,
      },
      sessions: sessions.map((x) => {
        const c = num(x.content);
        const tr = num(x.trainer_rating);
        const d = num(x.delivery);
        return {
          id: Number(x.id),
          title: x.title,
          date: x.date,
          trainer: x.trainer ?? null,
          session_type: x.session_type ?? null,
          responses: Number(x.responses),
          content: c,
          trainer_rating: tr,
          delivery: d,
          // The headline per session: the mean of its three averages.
          overall: c === null || tr === null || d === null
            ? null
            : Math.round(((c + tr + d) / 3) * 10) / 10,
        };
      }),
      limit: filters.limit,
      offset: filters.offset,
    };
  }
}

/** A Postgres timestamp ("2026-11-27 07:12:46.1+00") as real ISO for the browser. */
function isoTime(value: string | Date | null): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value.replace(' ', 'T').replace(/\+(\d\d)$/, '+$1:00'));
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}
