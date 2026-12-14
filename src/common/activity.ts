/**
 * The activity catalogue — what can appear in the admin dashboard's Recent
 * Activity panel.
 *
 * CODE, not data, for the third time in this codebase (`permissions.ts`,
 * `badges.ts`, `workforce.ts`) and for the same reason each time: a type
 * string means something only because a writer emits it and the UI knows how
 * to render it. A type nobody writes is a legend entry for an event that can
 * never happen.
 *
 * `group` is what the panel prints down the right-hand side and what colours
 * the row's icon. It is deliberately coarse — five groups, not one per type —
 * because the panel is scanned, not read.
 */

export const ACTIVITY_TYPES = {
  user_created: { label: 'User created', group: 'users' },
  user_updated: { label: 'User updated', group: 'users' },
  user_deactivated: { label: 'User deactivated', group: 'users' },
  user_reactivated: { label: 'User reactivated', group: 'users' },
  // Direct HR system import (0120): connect, disconnect and each import.
  'hr_connection.connected': { label: 'HR system connected', group: 'users' },
  'hr_connection.removed': { label: 'HR system disconnected', group: 'users' },
  'hr_connection.uploaded': { label: 'HR export file uploaded', group: 'users' },
  'hr_import.completed': { label: 'People imported from HR', group: 'users' },
  /*
   * A platform admin opened a support session inside this tenant.
   *
   * Written into the TENANT's feed, not ours. Edstellar entering a customer's
   * account is the customer's business, and a support tool that leaves no
   * trace on the side being supported is the kind nobody should have to take
   * on trust. Its own type rather than a reused one, so the label is accurate
   * and the row can be found later.
   */
  support_session_started: {
    label: 'Edstellar support signed in',
    group: 'users',
  },
  // My progress shared with a manager (0100): created, opened by the manager
  // or an admin (one row per viewer per share per India day), and stopped
  // (by the learner, or replaced by a new share).
  'progress_share.created': { label: 'Progress shared with manager', group: 'users' },
  'progress_share.viewed': { label: 'Shared progress viewed', group: 'users' },
  'progress_share.stopped': { label: 'Progress sharing stopped', group: 'users' },
  // Admin AI assistant (0126, v2 docs/ai-tutor/06 A6): an admin opened one
  // learner's report through the assistant. Who looked at whom; never the question.
  'ai_assistant.person_viewed': { label: 'Learner report viewed in AI assistant', group: 'users' },

  course_created: { label: 'Course created', group: 'content' },
  course_updated: { label: 'Course updated', group: 'content' },
  course_published: { label: 'Course published', group: 'content' },
  course_deleted: { label: 'Course deleted', group: 'content' },
  // A course copied into a new draft (brief item 11).
  course_duplicated: { label: 'Course duplicated', group: 'content' },
  assessment_created: { label: 'Assessment created', group: 'content' },

  learning_assigned: { label: 'Learning assigned', group: 'assign' },
  journey_assigned: { label: 'Journey assigned', group: 'assign' },
  // A learner joined an open course, or booked an open session, from the
  // Course Catalogue on their own (2026-12-01). Logged so L&D has a lasting
  // record beside the bell notice, which is read once and gone.
  self_enrolled: { label: 'Self-enrolled', group: 'assign' },
  // Approval-required courses (0112): a learner asks, an admin decides.
  course_access_requested: { label: 'Course access requested', group: 'assign' },
  course_access_approved: { label: 'Course access approved', group: 'assign' },
  course_access_rejected: { label: 'Course access declined', group: 'assign' },
  // Due-date lock (0098): a learner asks for more time, an admin answers.
  due_date_extension_requested: { label: 'More time requested', group: 'assign' },
  due_date_extension_approved: { label: 'More time granted', group: 'assign' },
  due_date_extension_declined: { label: 'More time declined', group: 'assign' },

  session_created: { label: 'Session created', group: 'sessions' },
  session_completed: { label: 'Session completed', group: 'sessions' },
  session_rescheduled: { label: 'Session rescheduled', group: 'sessions' },
  attendance_marked: { label: 'Attendance marked', group: 'sessions' },

  certificate_issued: { label: 'Certificate issued', group: 'recognition' },
  certificate_revoked: { label: 'Certificate revoked', group: 'recognition' },
  // External certifications (0036). The SUBMISSION is logged as well as the
  // two decisions, because a claim that was refused is part of the story an
  // admin reading this panel is trying to follow — only recording approvals
  // would make the feed say a certification appeared from nowhere.
  external_certification_submitted: {
    label: 'External certification submitted',
    group: 'recognition',
  },
  external_certification_approved: {
    label: 'External certification approved',
    group: 'recognition',
  },
  external_certification_rejected: {
    label: 'External certification declined',
    group: 'recognition',
  },

  // Scoring rules (0095): every Save, Reset, Lock and Unlock, and every manual
  // points adjustment and its undo, so a change to what learners are paid is
  // never silent.
  scoring_rules_saved: { label: 'Scoring rules saved', group: 'recognition' },
  scoring_rules_reset: { label: 'Scoring rules reset to defaults', group: 'recognition' },
  scoring_rules_locked: { label: 'Scoring rules locked', group: 'recognition' },
  scoring_rules_unlocked: { label: 'Scoring rules unlocked', group: 'recognition' },
  points_adjusted: { label: 'Points adjusted', group: 'recognition' },
  points_adjustment_undone: { label: 'Points adjustment undone', group: 'recognition' },

  service_requested: { label: 'Edstellar service requested', group: 'services' },
  // xAPI receive (0090): the connection lifecycle and the two decisions an
  // Admin takes on a statement Spectra could not match to a person.
  xapi_connection_created: { label: 'xAPI connection created', group: 'services' },
  xapi_connection_revoked: { label: 'xAPI connection revoked', group: 'services' },
  xapi_statement_matched: { label: 'xAPI statement matched', group: 'services' },
  xapi_statement_discarded: { label: 'xAPI statement discarded', group: 'services' },
  // Learning history import (0132): counts only, never a person (D6).
  'history_import.committed': { label: 'Learning history imported', group: 'services' },
  'history_import.undone': { label: 'Learning history import undone', group: 'services' },
  referral_submitted: { label: 'Referral submitted', group: 'services' },
} as const;

export type ActivityType = keyof typeof ACTIVITY_TYPES;

/** The six groups, in the order the UI legends them. */
export const ACTIVITY_GROUPS = [
  'users',
  'content',
  'assign',
  'sessions',
  'recognition',
  'services',
] as const;

export type ActivityGroup = (typeof ACTIVITY_GROUPS)[number];

export function activityLabel(type: string): string {
  return (
    (ACTIVITY_TYPES as Record<string, { label: string }>)[type]?.label ?? type
  );
}

export function activityGroup(type: string): ActivityGroup {
  return (
    (ACTIVITY_TYPES as Record<string, { group: ActivityGroup }>)[type]?.group ??
    'content'
  );
}
