/**
 * The permission catalogue — `specs/rbac.md` §3.2.
 *
 * THIS FILE IS THE CATALOGUE. The database stores which roles hold which
 * permissions; it does not store what permissions exist. That split is
 * deliberate and it is the safety property of the whole feature:
 *
 *   a permission string means something ONLY because a guard checks it.
 *
 * So adding a permission is a code change, reviewed next to the guard that
 * enforces it. If the catalogue were data too, an org admin could create
 * `delete_everything` in the roles UI and it would sit there enforcing
 * nothing — which is exactly the failure the current `/admin/roles` mock has,
 * and it must not survive into the real implementation.
 *
 * `RolePermissionsService` validates every incoming key against `PERMISSIONS`
 * and rejects an unknown one with 422. A permission REMOVED from this object
 * leaves harmless orphan rows in `role_permissions` that no guard reads — the
 * grant simply stops meaning anything, which is the correct direction to fail.
 */

/**
 * Permission id -> the label the roles UI shows.
 *
 * Most of these are the ones the original `/admin/roles` screen listed, keyed
 * identically, so wiring that screen up did not change labels an admin had
 * already seen. `manage_roles` is what the roles screen needs to guard itself,
 * `view_team_learning` is the manager's extra module (decision 2), and five
 * belong to the trainer portal — of which two, `complete_session` and
 * `manage_session_roster`, exist precisely so a trainer role can be seen NOT
 * to hold them (decisions 7, 8).
 *
 * THREE CHANGES WERE MADE WHEN THE GUARDS WENT ON THE ROUTES, and they are the
 * reason this list is not simply the mock's list plus the new work. Ticking a
 * box that no guard reads is the mock's defect one layer down, so every entry
 * here now has a route behind it:
 *
 *   - `manage_departments` was REMOVED. There is no department to manage:
 *     `users.department` is free text with no table behind it and no CRUD
 *     endpoint (`specs/rbac.md` §8.2), so nothing could ever have enforced it.
 *     Setting a person's department is `edit_employees`. When the departments
 *     table in §8.2 lands, the permission comes back with the routes that need
 *     it. Existing grants naming it become orphan rows that no guard reads,
 *     which is the documented safe direction to fail.
 *   - `manage_certificates` was ADDED. Issuing and revoking a certificate had
 *     no permission at all, so `view_certificates` was the only certificate
 *     entry and a role that could merely look could also revoke.
 *   - `manage_sessions` was ADDED, for creating and editing a session. The
 *     three session permissions that existed all describe running one that
 *     already exists.
 *
 * `manage_assessments` was also relabelled to say what its routes actually do
 * — attach an assessment to a course — because `build_assessments` covers
 * authoring and two labels reading "assessments" told an admin nothing about
 * which was which.
 */
export const PERMISSIONS = {
  view_dashboard: 'View dashboard',
  view_employees: 'View employees',
  edit_employees: 'Edit employees',
  upload_content: 'Upload content',
  build_assessments: 'Build assessments',
  assign_learning: 'Assign learning',
  manage_users: 'Manage users',
  view_reports: 'View reports',
  manage_courses: 'Manage courses',
  manage_assessments: 'Attach assessments to courses',
  // Free-text answers (0111): read the grading queue and grade an attempt
  // waiting in pending_review. Separate from build_assessments because
  // grading means reading learners' own written answers, and an org may want
  // a trainer to grade without being able to edit the quiz.
  grade_assessments: 'Grade free-text answers',
  view_certificates: 'View certificates',
  manage_certificates: 'Issue and revoke certificates',
  manage_sessions: 'Create and edit training sessions',
  // Enforced by `@Permissions('manage_journeys')` on every journey write
  // route (create, update, delete, reorder courses) in
  // `modules/journeys/admin-journeys.controller.ts`. The two assign routes
  // use `assign_learning` instead, matching how courses are assigned.
  manage_journeys: 'Create and edit learning journeys',
  manage_roles: 'Manage roles and permissions',
  view_team_learning: 'View team learning',
  // Trainer portal (`specs/rbac.md` §3.6.1). Each is additionally scoped to
  // sessions where the caller IS the trainer — the permission says whether he
  // may do it at all, `trainer_user_id = me` says to which sessions.
  view_own_sessions: 'View own training sessions',
  view_session_participants: 'View session participants',
  mark_attendance: 'Mark session attendance',
  // Deliberately NOT granted to a trainer (decisions 7 and 8): completing a
  // session credits every attendee with the training, its hours and its
  // completion, and a roster change creates course assignments. Both stay with
  // an org admin. They are catalogued so the roles UI can show them as
  // withheld rather than absent.
  complete_session: 'Mark a session completed',
  manage_session_roster: 'Add or remove session participants',
  // Edstellar Services. Guarded on both routes in
  // `modules/services/services.controller.ts` — submitting a request and
  // reading this org's past ones. Separate from every other permission
  // because it is the one action that reaches OUTSIDE the tenant: it puts the
  // organization's name, a contact and a budget range in front of Edstellar's
  // sales team. An org may well want its content admins building courses
  // without being able to open a commercial conversation on its behalf.
  request_services: 'Request Edstellar services',

  // Renaming the organization, and its industry/region. Separate from
  // `manage_users` because adding a person and renaming the company are
  // different jobs at different levels, and a restricted admin role should be
  // able to hold the first without the second.
  //
  // It deliberately does NOT cover the contract, the plan, the billing cycle
  // or the seat limit. Those are `@PlatformAdmin()` only — a tenant editing
  // its own commercial terms, or raising its own seat cap, would make both
  // meaningless.
  manage_organization: 'Edit organization settings',
  moderate_community: 'Moderate the learning community',
  manage_scoring: 'Edit scoring rules and adjust points',

  // Referrals. Guarded on the tenant routes in
  // `modules/referrals/referrals.controller.ts` — filing a referral and reading
  // this org's own ones. Separate from every other permission for the same
  // reason as `request_services`: it is an action that reaches OUTSIDE the
  // tenant, putting a prospect's details in front of Edstellar and sending an
  // email on Edstellar's brand. An org may want content admins who cannot open
  // a commercial conversation on its behalf. (The platform queue is
  // `@PlatformAdmin()` and carries no permission, like the services queue.)
  manage_referrals: 'Refer companies to Edstellar',
  // xAPI receive (0090): create and revoke xAPI connections (a credential that
  // can WRITE completions), and match or discard unmatched statements. Every
  // route in `modules/xapi/admin-integrations.controller.ts` carries it.
  manage_integrations: 'Manage integrations (xAPI connections)',
} as const;

/** Every valid permission id. */
export type Permission = keyof typeof PERMISSIONS;

/** Ordered ids — the order the roles UI renders its rows in. */
export const PERMISSION_IDS = Object.keys(PERMISSIONS) as Permission[];

/**
 * Which portal's routes check each permission, and so which roles a grant can
 * mean something for (§10.65).
 *
 * - An ADMIN permission works for a role on ANY portal. On an admin-portal
 *   role it is what it always was; ticked for a Learner, Manager or Trainer
 *   role it is an EXTRA: that person keeps their own portal and also gets the
 *   admin module (sidebar, buttons, and the API via `RolesGuard`).
 * - A learner permission (`view_team_learning`) or trainer permission works
 *   only on its own portal. Learner and trainer routes stay their portal's,
 *   so ticking My Team for an admin-portal role would do nothing, and the
 *   matrix shows that cell as not applicable.
 *
 * `mark_attendance` guards an admin route and a trainer route, so it lists both.
 * Typed as a total `Record`, so adding a permission without naming its portal
 * fails the type check.
 */
export const PERMISSION_PORTALS: Record<Permission, readonly RolePortal[]> = {
  view_dashboard: ['admin'],
  view_employees: ['admin'],
  edit_employees: ['admin'],
  upload_content: ['admin'],
  build_assessments: ['admin'],
  assign_learning: ['admin'],
  manage_users: ['admin'],
  view_reports: ['admin'],
  manage_courses: ['admin'],
  manage_assessments: ['admin'],
  grade_assessments: ['admin'],
  view_certificates: ['admin'],
  manage_certificates: ['admin'],
  manage_sessions: ['admin'],
  manage_journeys: ['admin'],
  manage_roles: ['admin'],
  view_team_learning: ['learner'],
  view_own_sessions: ['trainer'],
  view_session_participants: ['trainer'],
  mark_attendance: ['admin', 'trainer'],
  complete_session: ['admin'],
  manage_session_roster: ['admin'],
  request_services: ['admin'],
  manage_organization: ['admin'],
  moderate_community: ['admin'],
  manage_scoring: ['admin'],
  manage_referrals: ['admin'],
  manage_integrations: ['admin'],
};

/** True when granting `permission` to a role on `portal` has any effect. */
export function permissionAppliesTo(permission: Permission, portal: string): boolean {
  const portals = PERMISSION_PORTALS[permission] as readonly string[];
  return portals.includes('admin') || portals.includes(portal);
}

/** Shape the roles UI receives from `GET /api/admin/permissions`. */
export interface PermissionDescriptor {
  id: Permission;
  label: string;
  portals: readonly RolePortal[];
}

export const PERMISSION_CATALOGUE: PermissionDescriptor[] = PERMISSION_IDS.map(
  (id) => ({ id, label: PERMISSIONS[id], portals: PERMISSION_PORTALS[id] }),
);

/** Narrowing guard for anything arriving from a request body or the database. */
export function isPermission(value: unknown): value is Permission {
  return typeof value === 'string' && value in PERMISSIONS;
}

/**
 * Keeps only the ids this build actually enforces, preserving catalogue order.
 *
 * Used when reading `role_permissions` back out: a row naming a permission
 * this build no longer has must not reach a JWT claim, or a guard added later
 * under the same name would silently honour a grant nobody reviewed.
 */
export function filterKnownPermissions(values: readonly unknown[]): Permission[] {
  const held = new Set(values.filter(isPermission));
  return PERMISSION_IDS.filter((id) => held.has(id));
}

/**
 * Which portal a role's holders land in (`roles.portal`).
 *
 * A closed, small set — NOT one per role. A role earns a portal only when its
 * work has no home in an existing one (`specs/rbac.md` §3.1.1):
 *
 * - `learner` — a manager lives here, because their work is learner-shaped:
 *   their own learning plus a view of their team's (decision 2).
 * - `trainer` — a trainer lives here, because running sessions is neither
 *   learner-shaped nor admin work, and decision 6 is explicit that he is not
 *   an admin.
 *
 * `users.role` is written from this and remains the portal selector. It is
 * plain `TEXT` in Postgres with no CHECK constraint, so adding `trainer` costs
 * no column migration. The 22 existing `@Roles()` decorators stay untouched:
 * a trainer matches none of them, which is the point.
 */
export const ROLE_PORTALS = ['admin', 'learner', 'trainer'] as const;
export type RolePortal = (typeof ROLE_PORTALS)[number];

/**
 * How wide a role's people-reads are (`roles.scope`) — `specs/rbac.md` §3.5.
 *
 * This is the row dimension, orthogonal to the permission itself: `view_employees`
 * says *whether* you may list employees, `scope` says *which* ones. Resolved
 * server-side from the actor's own row, never from a request parameter — the
 * same rule `organizationId` follows, because a scope a client can name is a
 * scope a client can widen.
 */
export const ROLE_SCOPES = ['org', 'department', 'self'] as const;
export type RoleScope = (typeof ROLE_SCOPES)[number];

/**
 * The roles every organization is created with (§3.7).
 *
 * `manager` is seeded because the owner named it, but it is an ordinary row:
 * an org may rename it, delete it, or add `trainer` beside it. `isSystem` only
 * marks the three so the lockout guards have something to hold on to — it does
 * not make them special to any guard.
 */
export interface SystemRoleSeed {
  key: string;
  label: string;
  portal: RolePortal;
  scope: RoleScope;
  permissions: readonly Permission[];
}

export const SYSTEM_ROLES: readonly SystemRoleSeed[] = [
  {
    key: 'admin',
    label: 'Admin',
    portal: 'admin',
    scope: 'org',
    permissions: PERMISSION_IDS,
  },
  {
    key: 'manager',
    label: 'Manager',
    portal: 'learner',
    scope: 'department',
    // Only My Team. `view_dashboard` and `view_reports` were seeded here once,
    // when admin permissions on a learner-portal role did nothing; now that
    // they are extras that take effect (§10.65) they would hand every manager
    // the admin Dashboard and Reports. Removed from existing orgs by 0075.
    permissions: ['view_team_learning'],
  },
  {
    key: 'learner',
    label: 'Learner',
    portal: 'learner',
    scope: 'self',
    permissions: [],
  },
] as const;

/**
 * NOT part of `SYSTEM_ROLES`, on purpose.
 *
 * Not every organization runs its own training, so seeding a trainer role into
 * all of them would put an empty role in front of every admin. It is created
 * per organization on request — `scripts/create-org-role.mjs`, or the roles UI
 * once that ships — and this is the shape it is created with.
 */
export const TRAINER_ROLE: SystemRoleSeed = {
  key: 'trainer',
  label: 'Trainer',
  portal: 'trainer',
  scope: 'self',
  permissions: ['view_own_sessions', 'view_session_participants', 'mark_attendance'],
};

/**
 * The role an existing user is backfilled onto, from the `users.role` they
 * already have. `users.role` is the portal selector, so this mapping is total
 * and lossless in that direction — every current user is either an admin or a
 * learner, and nobody is currently a manager because the role did not exist.
 */
export const BACKFILL_ROLE_KEY: Record<'admin' | 'learner', string> = {
  admin: 'admin',
  learner: 'learner',
};
