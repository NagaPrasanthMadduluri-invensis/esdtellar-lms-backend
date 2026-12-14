/**
 * The notification catalogue — the eleventh catalogue-as-code, after
 * `permissions`, `badges`, `workforce`, `course-taxonomy`, `lesson-content`,
 * `assessment-questions`, `edstellar-services`, `session-enrolment`,
 * `tenant-account` and `billing`.
 *
 * Same argument every time: a value means something only because something
 * reads it. Here two things do — the bell's icon and grouping, and the
 * `@IsIn` on the read/filter DTO — so the list lives in code beside the
 * services that write it, and the browser mirrors it in
 * `client/lib/notifications.js`.
 *
 * What is NOT here is the wording. `title` and `body` are composed at write
 * time and stored on the row, because they name a course or a person that may
 * later be renamed or deleted, and a notification describing what happened
 * then must keep saying that. The catalogue owns only what is stable: which
 * audience a type belongs to, how it groups, and which icon it takes.
 */

/** Which portal's bell a type can appear in. Documentation, and a guard. */
export type NotificationAudience = 'learner' | 'admin' | 'trainer' | 'platform';

export interface NotificationTypeDef {
  /** Fallback label when a row somehow has no title. */
  label: string;
  /** Colours the icon and groups the list. */
  group: 'learning' | 'recognition' | 'sessions' | 'people' | 'commercial';
  /** A lucide component NAME (§10.3.1.6) — the browser maps it. */
  icon: string;
  /** Who this type is ever sent to. */
  audience: NotificationAudience[];
  /**
   * How this type reaches an INBOX, on top of the bell.
   *
   *   transactional — a decision or an obligation addressed to one named
   *                   person. Suppressed only by the master switch.
   *   announcement  — news broadcast to an audience. Opt-outable per group,
   *                   carries List-Unsubscribe, and additionally requires
   *                   the organization to have turned announcements on.
   *   none          — bell only, never emailed.
   *
   * This belongs in the catalogue rather than a parallel `email-policy.ts`
   * for the reason the header gives: it is a STABLE, structural fact decided
   * once per type, exactly like `audience`. A parallel map would be free to
   * drift, and — because the object below is `satisfies Record<string,
   * NotificationTypeDef>` — putting it here makes a 26th type a COMPILE
   * ERROR until somebody decides how it reaches an inbox. That error is the
   * whole value.
   *
   * It is deliberately not a boolean. "Does it email" and "may the recipient
   * refuse it" are different questions with different legal consequences,
   * and a boolean collapses them.
   */
  email: EmailPolicy;
  /**
   * The words on the email's button.
   *
   * Per type because "Open in Spectra LMS" tells the reader nothing about
   * what happens next, and a button that does not name its destination is
   * the one people do not press. "Start learning" and "View my certificate"
   * are different promises and should not share a label.
   */
  cta: string;
  /**
   * One optional line under the button, saying why this matters.
   *
   * Deliberately absent on the administrative and commercial types: an
   * encouraging sentence under "Seat request raised" reads as filler, and
   * filler on every email is how people stop reading any of them.
   */
  aspiration?: string;
}

/** @see NotificationTypeDef.email */
export type EmailPolicy = 'transactional' | 'announcement' | 'none';

export const NOTIFICATION_TYPES = {
  /* ── The learner's own learning ── */
  course_assigned: {
    label: 'New course assigned',
    group: 'learning',
    icon: 'BookOpen',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Start learning',
    aspiration: 'Every course you finish adds to your learning hours and your record.',
  },
  journey_assigned: {
    label: 'New learning path assigned',
    group: 'learning',
    icon: 'Map',
    audience: ['learner'],
    email: 'transactional',
    cta: 'View the learning path',
    aspiration: 'A path is a sequence somebody chose. Each step unlocks the next.',
  },
  course_completed: {
    label: 'Course completed',
    group: 'learning',
    icon: 'CheckCircle2',
    audience: ['learner'],
    email: 'transactional',
    cta: 'See my progress',
    aspiration: 'That is one more course on your record, and the hours to go with it.',
  },
  course_due_soon: {
    label: 'Course due soon',
    group: 'learning',
    icon: 'CalendarClock',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Continue the course',
    aspiration: 'A short sitting now is easier than a long one on the deadline.',
  },
  /* Due TODAY, and the learner has not started. A separate type from
     course_due_soon (which fires 7/3/1 days out, for anyone not finished):
     this one is the last-day push to someone who has not opened the course at
     all, so its wording is a single aspirational sitting with the certificate
     at the end rather than "pick up where you left off". Transactional: it is
     about the learner's own deadline, not broadcast news. */
  course_due_today: {
    label: 'Course due today',
    group: 'learning',
    icon: 'CalendarClock',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Start now and finish today',
    aspiration: 'One focused sitting today and the certificate is yours.',
  },
  /* OVERDUE (2026-12-02, owner): the day after the due date passed and the
     course is still unfinished. Sent ONCE per course (no daily nagging), by
     the worker's overdue sweep. It is the red popup's main source. */
  course_overdue: {
    label: 'Course overdue',
    group: 'learning',
    icon: 'AlertTriangle',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Ask for more time',
    aspiration: 'Your progress is saved. Ask your L&D team for more time from the course page.',
  },
  /* Due-date lock (0098): a learner asked for more time on a locked course.
     Bell only, to admins whose role holds assign_learning. */
  due_extension_requested: {
    label: 'More time requested',
    group: 'learning',
    icon: 'CalendarClock',
    audience: ['admin'],
    email: 'none',
    cta: 'Review the request',
  },
  due_extension_approved: {
    label: 'More time granted',
    group: 'learning',
    icon: 'CalendarClock',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Open the course',
  },
  due_extension_declined: {
    label: 'More time not granted',
    group: 'learning',
    icon: 'CalendarClock',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Open the course',
  },
  /* An admin asked this learner to finish a specific course, from the
     dashboard's Action Required panel. Transactional (an obligation addressed
     to one person), unlike manager_nudge which is an announcement. */
  course_nudge: {
    label: 'A reminder to finish your course',
    group: 'learning',
    icon: 'BellRing',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Open the course',
    aspiration: 'Finishing it adds to your learning hours and your record.',
  },

  /* Self-enrolment opened (0035). TWO types rather than one "something is
     open", because the two are different invitations: a course can be
     started now and a session is a date somebody has to keep free. One
     shared sentence would be wrong for whichever it was not written for —
     the same reason a session already announces to its three audiences in
     three sentences below. */
  course_open_enrolment: {
    label: 'A course is open to join',
    group: 'learning',
    icon: 'BookOpen',
    audience: ['learner'],
    email: 'announcement',
    cta: 'Add to my learning',
    aspiration: 'Nothing is added to your courses until you choose it.',
  },
  session_open_enrolment: {
    label: 'A session is open for booking',
    group: 'sessions',
    icon: 'CalendarPlus',
    audience: ['learner'],
    email: 'announcement',
    cta: 'Book my place',
    aspiration: 'Places are limited and are taken in the order people book.',
  },
  /* Self-enrolment confirmations (the booked-on-a-session one reuses
     session_enrolled below). These are the "you did this yourself" receipts,
     transactional because they confirm an action the person just took. */
  course_self_enrolled: {
    label: 'You added a course',
    group: 'learning',
    icon: 'BookOpen',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Start learning',
    aspiration: 'It is in My Courses now. Your progress and hours count from here.',
  },

  /* A request to join an approval-required course was decided (0112).
     Transactional: a decision addressed to the one learner who asked. */
  course_access_approved: {
    label: 'Course access approved',
    group: 'learning',
    icon: 'CheckCircle2',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Start learning',
    aspiration: 'It is in My Courses now. Your progress and hours count from here.',
  },
  course_access_rejected: {
    label: 'Course access not approved',
    group: 'learning',
    icon: 'BookOpen',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Browse the catalogue',
  },

  /* ── Recognition ── */
  badge_earned: {
    label: 'Badge earned',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'announcement',
    cta: 'See my achievements',
    aspiration: 'Badges recognise consistent work rather than one good day.',
  },
  certificate_issued: {
    label: 'Certificate issued',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'transactional',
    cta: 'View my certificate',
    aspiration: 'Yours to download, keep and share. It does not expire.',
  },
  leaderboard_rank: {
    label: 'Leaderboard movement',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'announcement',
    cta: 'View the leaderboard',
    aspiration: 'Points come from courses completed, assessments passed, sessions attended and feedback given.',
  },

  /*
   * Celebrated on Learner Home (owner request 2026-12-03, common/achievements.ts).
   * Bell only: a milestone is news in the product, not in the inbox.
   */
  skill_gained: {
    label: 'Skill gained',
    group: 'recognition',
    icon: 'GraduationCap',
    audience: ['learner'],
    email: 'none',
    cta: 'See my skills',
  },
  points_milestone: {
    label: 'Points milestone',
    group: 'recognition',
    icon: 'Sparkles',
    audience: ['learner'],
    email: 'none',
    cta: 'View the leaderboard',
  },
  streak_milestone: {
    label: 'Learning streak',
    group: 'recognition',
    icon: 'Flame',
    audience: ['learner'],
    email: 'none',
    cta: 'Open Home',
  },
  leaderboard_best: {
    label: 'Leaderboard personal best',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'none',
    cta: 'View the leaderboard',
  },

  /* ── Sessions ──
     A session touches three audiences at once, which is why each gets its own
     type rather than one type fanned out: the trainer is being given work, the
     learner is being told where to be, and the admin is being told the
     assignment landed. Three sentences, not one. */
  session_assigned_trainer: {
    label: 'You are running a session',
    group: 'sessions',
    icon: 'CalendarCheck',
    audience: ['trainer'],
    email: 'transactional',
    cta: 'View the session',
  },
  session_trainer_set: {
    label: 'Trainer assigned to a session',
    group: 'sessions',
    icon: 'UserCheck',
    audience: ['admin', 'learner'],
    email: 'transactional',
    cta: 'View the session',
  },
  session_enrolled: {
    label: 'You are booked on a session',
    group: 'sessions',
    icon: 'CalendarCheck',
    audience: ['learner'],
    email: 'transactional',
    cta: 'See my sessions',
    aspiration: 'Your trainer marks attendance. That is what credits the training.',
  },
  session_cancelled: {
    label: 'Session cancelled',
    group: 'sessions',
    icon: 'CalendarX',
    audience: ['learner', 'trainer'],
    email: 'transactional',
    cta: 'See my sessions',
  },
  // A date moved, was added or was removed (0076). Facts list each change
  // ("Postponed: 5 Nov 2026 moved to 12 Nov 2026") and the dates now.
  session_rescheduled: {
    label: 'Session dates changed',
    group: 'sessions',
    icon: 'CalendarClock',
    audience: ['learner', 'trainer'],
    email: 'transactional',
    cta: 'See the new dates',
  },
  session_waitlisted: {
    label: 'You are on the waitlist',
    group: 'sessions',
    icon: 'CalendarClock',
    audience: ['learner'],
    email: 'transactional',
    cta: 'See my sessions',
    aspiration: 'If a place opens up you move up automatically, in the order people joined.',
  },
  session_booking_cancelled: {
    label: 'You gave up your place',
    group: 'sessions',
    icon: 'CalendarX',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Browse the catalogue',
    aspiration: 'You can book again from the catalogue while places last.',
  },
  /* The one notification in this catalogue that must carry NO actor. Every
     other type names who caused it; naming the author here would undo the
     anonymity the feedback form promises the learner (0032). */
  // A completed session asks each attendee who has not rated it, once
  // (2026-11-27). Transactional: it is addressed to the person who attended.
  session_feedback_requested: {
    label: 'Rate a session you attended',
    group: 'sessions',
    icon: 'MessageSquare',
    audience: ['learner'],
    email: 'transactional',
    cta: 'Give feedback',
  },
  session_feedback_received: {
    label: 'New session feedback',
    group: 'sessions',
    icon: 'MessageSquare',
    audience: ['trainer'],
    email: 'transactional',
    cta: 'Read the feedback',
    aspiration: 'Feedback is anonymous: three ratings, never a name.',
  },

  /* Course feedback (0034). The learner IS named, unlike
     `session_feedback_received` above — the owner's rule is "anonymous to
     everyone except the admin", and an admin is exactly who this goes to.
     Only the FIRST submission notifies; revising an answer must not ring a
     bell again. */
  course_feedback_received: {
    label: 'New course feedback',
    group: 'learning',
    icon: 'MessageSquare',
    audience: ['admin'],
    email: 'transactional',
    cta: 'Read the feedback',
  },

  /* External certifications (0036). Four types because four different
     people are being told four different things — the manager is being
     asked to confirm something they should know, L&D is being told a
     decision has reached them, and the learner is being told the outcome.
     §10.18's rule: one shared sentence would be wrong for three of them. */
  external_cert_submitted: {
    label: 'External certification to review',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner', 'admin'],
    email: 'transactional',
    cta: 'Review the claim',
  },
  external_cert_ready: {
    label: 'External certification awaiting final approval',
    group: 'recognition',
    icon: 'Award',
    audience: ['admin'],
    email: 'transactional',
    cta: 'Review the claim',
  },
  /* The MANAGER's yes — a step, not an outcome. It was sent as
     `external_cert_approved`, whose closing line says the certification now
     counts towards the learner's hours; at this point nothing has been added
     to their record yet, so the email was telling them something untrue. */
  external_cert_confirmed: {
    label: 'External certification confirmed by your manager',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'transactional',
    cta: 'View the details',
    aspiration: 'Nothing is added to your record until your L&D team gives the final approval.',
  },
  external_cert_approved: {
    label: 'External certification approved',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'transactional',
    cta: 'See my courses',
    aspiration: 'It now counts towards your learning hours and your completed courses.',
  },
  external_cert_rejected: {
    label: 'External certification not approved',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'transactional',
    cta: 'View the details',
  },

  /* ── A manager and their reports ── */
  manager_nudge: {
    label: 'Your manager nudged you',
    group: 'learning',
    icon: 'Bell',
    audience: ['learner'],
    email: 'announcement',
    cta: 'Continue learning',
    aspiration: 'Picking it back up takes less time than starting over.',
  },
  /* A learner shared My progress for a date range with their CURRENT
     reporting-line manager (0100). Transactional: it is addressed to one
     named person and links to a read-only view that expires in 30 days. */
  progress_shared: {
    label: 'Progress shared with you',
    group: 'people',
    icon: 'LineChart',
    audience: ['learner'],
    email: 'transactional',
    cta: 'View their progress',
  },

  /* ── The admin's org ── */
  learner_onboarded: {
    label: 'Learner onboarded',
    group: 'people',
    icon: 'UserPlus',
    audience: ['admin'],
    email: 'transactional',
    cta: 'Manage users',
  },
  /* A learner joined a course or session from the catalogue on their own.
     Bell only (email 'none'): self-enrolment can be high-volume, and L&D wants
     to SEE it in the bell, not have their inbox filled by it. The body names
     what was joined; the actor names who. */
  self_enrolment: {
    label: 'A learner self-enrolled',
    group: 'people',
    icon: 'UserPlus',
    audience: ['admin'],
    email: 'none',
    cta: 'View sessions',
  },

  /* A learner asked to join a course that needs approval (0112). Sent to the
     admins who hold `assign_learning`, the people who can approve it.
     Transactional: it is an obligation to decide, like a data request. */
  course_access_requested: {
    label: 'Course access requested',
    group: 'people',
    icon: 'UserPlus',
    audience: ['admin'],
    email: 'transactional',
    cta: 'Review the request',
  },

  /* Data-subject requests (0056). A learner asks to correct or delete their
     personal data from My Data; the org's admins are told so they can action
     it, and the learner gets a confirmation that it is under review. Both
     transactional — a request and an obligation addressed to named people, not
     broadcast news. */
  /**
   * A security incident affecting this organization (0066), sent by Edstellar
   * to the tenant's admins from the platform incident register. They are the
   * data CONTROLLER and may owe their own regulator and staff a notice, so
   * this is a legal duty of ours as processor: it is in UNSUPPRESSABLE
   * (email-types.ts) and ignores the email master switch.
   */
  security_incident_notice: {
    label: 'Security incident notice',
    group: 'people',
    icon: 'ShieldAlert',
    audience: ['admin'],
    email: 'transactional',
    cta: 'Read the notice',
  },
  data_request_received: {
    label: 'Data request to review',
    group: 'people',
    icon: 'ShieldCheck',
    audience: ['admin'],
    email: 'transactional',
    cta: 'Review the request',
  },
  data_request_submitted: {
    label: 'Your data request was received',
    group: 'people',
    icon: 'ShieldCheck',
    audience: ['learner', 'trainer', 'admin'],
    email: 'transactional',
    cta: 'View my request',
    aspiration: 'Your privacy matters to us. Your request is with your administrator now.',
  },

  /* ── Commercial, both directions ── */
  service_requested: {
    label: 'Service request raised',
    group: 'commercial',
    icon: 'Sparkles',
    audience: ['admin', 'platform'],
    email: 'transactional',
    cta: 'View the request',
  },
  service_request_answered: {
    label: 'Edstellar replied to your service request',
    group: 'commercial',
    icon: 'Sparkles',
    audience: ['admin'],
    email: 'transactional',
    cta: 'Read the reply',
  },
  service_request_message: {
    label: 'Edstellar wrote on your service request',
    group: 'commercial',
    icon: 'Sparkles',
    audience: ['admin'],
    email: 'transactional',
    cta: 'Read the message',
  },
  service_request_org_message: {
    label: 'A customer wrote on a service request',
    group: 'commercial',
    icon: 'Sparkles',
    audience: ['platform'],
    email: 'transactional',
    cta: 'Open the conversation',
  },
  seat_requested: {
    label: 'Seat request raised',
    group: 'commercial',
    icon: 'Users',
    audience: ['admin', 'platform'],
    email: 'transactional',
    cta: 'View seat requests',
  },
  seat_request_answered: {
    label: 'Edstellar answered your seat request',
    group: 'commercial',
    icon: 'Users',
    audience: ['admin'],
    email: 'transactional',
    cta: 'View seats',
  },
  /**
   * A tenant filed a referral. Platform-only and `email: 'none'` — Edstellar's
   * staff work the queue from the bell, and a cold email per referral to our
   * own team is noise. (The PROSPECT's invitation is a separate direct email,
   * §10.36 — it has no bell and is not a notification.)
   */
  referral_received: {
    label: 'New referral',
    group: 'commercial',
    icon: 'Gift',
    audience: ['platform'],
    email: 'none',
    cta: 'View referrals',
  },
  /**
   * A referral the admin filed became an active customer. Emailed, because it
   * is good news that unlocks a discount and the admin is unlikely to be
   * watching the queue for it.
   */
  referral_converted: {
    label: 'Your referral became a customer',
    group: 'commercial',
    icon: 'Gift',
    audience: ['admin'],
    email: 'transactional',
    cta: 'View my referrals',
  },
  /**
   * An email to somebody in this organization gave up after its retries.
   *
   * **`email: 'none'`, and that is not a preference — it is the loop
   * guard.** This type fires precisely when sending is broken, so emailing
   * it would enqueue a message through the machinery that has just failed;
   * if the cause is the transport rather than one address, every failure
   * notification fails and notifies, which is an outbox that fills itself.
   * The bell is the right channel for news about the inbox.
   *
   * It names the recipient and the reason rather than saying "an email
   * failed", because the admin's next step depends entirely on which: a
   * mistyped address is theirs to fix on the person's record, and a refused
   * credential is not.
   */
  email_delivery_failed: {
    label: 'Email could not be delivered',
    group: 'people',
    icon: 'MailWarning',
    audience: ['admin'],
    email: 'none',
    cta: 'Open email delivery',
  },
  /* ── Learning community ── */
  community_reply: {
    label: 'New reply in the community',
    group: 'people',
    icon: 'MessageSquare',
    audience: ['learner'],
    email: 'none',
    cta: 'Open the discussion',
    aspiration: 'Someone joined a post you started.',
  },
  kudos_received: {
    label: 'You received kudos',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'transactional',
    cta: 'See it in the community',
    aspiration: 'A colleague recognised you.',
  },
  community_post_removed: {
    label: 'A community post was removed',
    group: 'people',
    icon: 'ShieldAlert',
    audience: ['learner'],
    email: 'none',
    cta: 'Open the community',
  },
  /* A learner reported a community post or reply (0131). Bell only, to the
     organisation's moderators (moderate_community). */
  community_post_reported: {
    label: 'A community post was reported',
    group: 'people',
    icon: 'ShieldAlert',
    audience: ['admin'],
    email: 'none',
    cta: 'Review the report',
  },
  /* ── Scoring rules and manual points (0095) ── */
  // Bell only: a rule change or an award is read where points are shown.
  scoring_rules_updated: {
    label: 'Scoring rules updated',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'none',
    cta: 'See how points work',
  },
  points_awarded: {
    label: 'You were awarded points',
    group: 'recognition',
    icon: 'Award',
    audience: ['learner'],
    email: 'none',
    cta: 'See your points',
  },
  /* ── Direct messages ── */
  // `email: 'none'` on purpose: a DM is read where it was sent (the Messages
  // page, whose unread count surfaces it), and emailing every message would
  // turn a conversation into an inbox flood. The bell is the ping.
  direct_message: {
    label: 'New message',
    group: 'people',
    icon: 'MessageSquare',
    audience: ['learner'],
    email: 'none',
    cta: 'Open messages',
    aspiration: 'Someone on your learning sent you a message.',
  },
} as const satisfies Record<string, NotificationTypeDef>;

export type NotificationType = keyof typeof NOTIFICATION_TYPES;

export const NOTIFICATION_TYPE_IDS = Object.keys(
  NOTIFICATION_TYPES,
) as NotificationType[];

export function notificationLabel(type: string): string {
  return (
    (NOTIFICATION_TYPES as Record<string, NotificationTypeDef>)[type]?.label ??
    'Notification'
  );
}

/** How many a bell shows before it gives up counting. */
export const UNREAD_BADGE_CAP = 9;

/**
 * "Anita Desai", or their email, or "Edstellar" when there is no actor.
 *
 * One helper rather than the same template literal in eight services: the
 * notification body reads "<somebody> assigned you a course", and a blank
 * there turns a sentence into a fragment. Takes the loose shape every service
 * already has to hand from `@CurrentUser()`.
 */
export function actorLabel(
  actor?: { firstName?: string; lastName?: string; email?: string } | null,
): string {
  if (!actor) return 'Edstellar';
  const name = `${actor.firstName ?? ''} ${actor.lastName ?? ''}`.trim();
  return name || actor.email || 'Edstellar';
}
