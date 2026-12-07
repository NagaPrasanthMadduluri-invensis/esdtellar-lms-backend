/**
 * The Edstellar services catalogue — the SERVER's half.
 *
 * Seventh catalogue-as-code here, after permissions, badges, workforce,
 * course-taxonomy, lesson-content and assessment-questions. Same argument as
 * every one of those: a value means something only because something reads it,
 * and here the reader is a validator — a request naming a service Edstellar
 * does not offer is refused with a 422 listing what it does.
 *
 * DELIBERATELY ONLY THE NAMES. The browser's mirror
 * (`client/lib/edstellar-services.js`) carries the same 42 names plus the
 * grouping, the descriptions and the per-service question sets, which together
 * run to ~70KB. None of that is enforceable: the grouping is navigation, the
 * descriptions are copy, and the questions vary per service while the answers
 * are stored as one JSON blob either way. Copying it here would double the
 * maintenance and validate nothing.
 *
 * What IS enforced is the name, because that is the field a human at Edstellar
 * routes the request by. Adding a service means editing both files; if they
 * drift, the browser offers something the API refuses by name — loud, not
 * silent.
 */

export const SERVICE_NAMES = [
  "Training Needs Analysis (TNA)",
  "Learning Strategy & Design",
  "Competency Framework Design",
  "Content Development",
  "Learning Technology Advisory",
  "Organisational Development (OD)",
  "Culture Transformation",
  "Change Management",
  "Team Effectiveness",
  "Succession Planning",
  "Psychometric Assessment",
  "Leadership Assessment",
  "MBTI",
  "DISC Assessment",
  "360\u00b0 Feedback",
  "Competency Assessment",
  "Assessment Centre",
  "Digital & Technology Skills",
  "Finance for Non-Finance",
  "Sales & Business Development",
  "Project Management",
  "POSH / Prevention of Harassment",
  "Safety & HSE Training",
  "Data Privacy (GDPR / DPDP)",
  "Ethics & Code of Conduct",
  "First-Time Manager Programme",
  "Leadership Development",
  "Coaching Skills for Managers",
  "Hi-Po / Succession Development",
  "Communication & Presentation",
  "Customer Service Excellence",
  "Negotiation & Influencing",
  "Emotional Intelligence (EQ)",
  "Skills Intelligence Platform (SIP)",
  "TNA / TNI Engine",
  "Assessment & LMS Tooling",
  "Custom LMS Implementation",
  "Capability Transformation",
  "Blended / On-the-Job Learning",
  "Imperium \u2014 Executive Retreats",
  "Polaris \u2014 Team Alignment",
  "Invensis Learning \u2014 Certifications",
];

export type ServiceName = (typeof SERVICE_NAMES)[number];

export function isServiceName(value: string): boolean {
  return SERVICE_NAMES.includes(value);
}

/**
 * Where a request has got to. Stored as text, not an enum type: these are
 * workflow labels an account manager moves through, and adding a fifth must
 * not need a migration.
 */
export const REQUEST_STATUSES = [
  'pending',
  'in_discussion',
  'proposal_sent',
  'completed',
  'declined',
  'closed',
] as const;

export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/**
 * Statuses after which the conversation is read-only. `closed` is the legacy
 * value, kept valid so existing rows need no data migration. Edstellar can
 * reopen a request by changing its status back.
 */
export const CLOSED_STATUSES: readonly string[] = [
  'completed',
  'declined',
  'closed',
];

export function isClosedStatus(status: string): boolean {
  return CLOSED_STATUSES.includes(status);
}

/** `service` is the per-service form, `course_training` is a course request. */
export const REQUEST_KINDS = ['service', 'course_training'] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

/** The `service` value a course training request is filed under. */
export const COURSE_TRAINING_SERVICE = 'Course training';

export const PARTICIPANT_LEVELS = [
  'new_hire',
  'experienced',
  'manager',
  'senior_leader',
] as const;
export const DELIVERY_MODES = ['onsite', 'virtual', 'hybrid'] as const;
export const TRAINING_DURATIONS = [
  'half_day',
  'one_day',
  'two_days',
  'custom',
] as const;

/** Longest message in a request conversation, in characters. */
export const MESSAGE_MAX_LENGTH = 2000;
/** Most courses one training request may carry. */
export const MAX_COURSES_PER_REQUEST = 20;

export const CLOSED_REQUEST_MESSAGE =
  'This request is closed. Send a new request to continue.';

const MAX_SEARCH_TOKENS = 5;

/**
 * Turns what a person typed into a Postgres prefix tsquery string
 * (`alp:* & man:*`) for `to_tsquery('simple', ...)`, or null when nothing
 * searchable is left.
 *
 * Everything that is not a letter or a digit is dropped, which removes every
 * tsquery operator (`& | ! ( ) : * '` and backslash) so the result cannot be
 * a syntax error or an injected operator. The value is still passed to the
 * database as a bound parameter.
 */
export function toPrefixTsQuery(q: string | null | undefined): string | null {
  if (!q) return null;
  const tokens = q
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0)
    .slice(0, MAX_SEARCH_TOKENS);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `${t}:*`).join(' & ');
}
