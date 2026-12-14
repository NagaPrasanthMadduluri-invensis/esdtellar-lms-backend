/**
 * Single barrel for the Drizzle schema. `DatabaseService` is typed against this
 * object, so anything exported here is queryable as `db.select().from(...)`.
 *
 * The tables mirror the live Postgres database exactly (they were originally
 * introspected from the legacy `lib/db/schema.js`, then ported from SQLite to
 * PostgreSQL). The only additive change this layer
 * introduces is the set of secondary indexes declared alongside each table —
 * see `database/migrations/` for how those are applied safely.
 */
export * from './organizations.schema';
export * from './users.schema';
export * from './roles.schema';
export * from './courses.schema';
// Depends on courses + users; certificates and enrollments below depend on it
// in turn, so it must be exported here, before either.
export * from './journeys.schema';
export * from './enrollments.schema';
export * from './assessments.schema';
export * from './sessions.schema';
export * from './scorm.schema';
export * from './certificates.schema';
// Depends on users only. Last because nothing depends on it.
export * from './activity.schema';
// Depends on organizations + users. Nothing depends on it.
export * from './services.schema';
// Depends on organizations + users. Nothing depends on it.
export * from './billing.schema';
// Depends on organizations + users. Nothing depends on it.
export * from './seats.schema';
// Depends on organizations + users. Nothing depends on it.
export * from './referrals.schema';

/** Per-recipient notifications with read state (0030). */
export * from './notifications.schema';

/** Session feedback, written by learners and read anonymised by trainers (0032). */
export * from './feedback.schema';

/** Editable course-feedback templates and the answers learners gave (0034). */
export * from './course-feedback.schema';

/** External certifications and their two-step approval trail (0036). */
export * from './external-certifications.schema';
export * from './community.schema';

/** Two-way direct messages between people in one org (0054). */
export * from './direct-messages.schema';

/** The email outbox, suppressions, preferences and reset tokens (0037). */
export * from './email.schema';
export * from './audit.schema';

/** Data-subject correction/deletion requests, filed from My Data (0056). */
export * from './data-requests.schema';

/** Admin TOTP multi-factor enrolment (0058). */
export * from './user-mfa.schema';

/** Append-only consent history: acknowledgements, choices, withdrawals (0065). */
export * from './consent-events.schema';

/** The security incident register: incidents, affected orgs, timeline (0066). */
export * from './security-incidents.schema';

/** Competency foundation: skills catalogue, course mapping, gained skills (0070). */
export * from './competencies.schema';

/** Stored AI insights, one latest per (org, subject, kind) (0071). */
export * from './ai-insights.schema';

/** AI token/cost ledger and the tutor's per-learner daily counter (0124). */
export * from './ai-usage.schema';

/** AI tutor content index and conversations (0125). */
export * from './ai-tutor.schema';

/** Admin AI learning assistant: conversations and the daily counter (0126). */
export * from './ai-assistant.schema';

/** Daily engagement (active time) accumulator, compared to learning hours (0072). */
export * from './engagement.schema';

/** xAPI receive: connections, statements, external completions (0090). */
export * from './xapi.schema';

/** HR sync: one HRIS Hub connection per organization (0092). */
export * from './hris.schema';
export * from './hr-integrations.schema';

/** Editable scoring rules, lock and manual point adjustments (0095). */
export * from './scoring.schema';

/** Edstellar course list for the Services search (0097). */
export * from './edstellar-courses.schema';

/** Learner requests for more time on an overdue course (0098). */
export * from './due-date-extensions.schema';

/** My progress shared with a manager, for a date range (0100). */
export * from './progress-shares.schema';

/** Daily dashboard figures per organization, for trends (0127). */
export * from './kpi-snapshots.schema';

/** Lesson notes, saved courses, learning done elsewhere, community reports (0128-0131). */
export * from './learner-extras.schema';

/** Learning history import batches and their staged rows (0132). */
export * from './history-import.schema';
