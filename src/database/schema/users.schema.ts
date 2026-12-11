import { sql } from 'drizzle-orm';
import { index, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Mirrors the `users` table, including the four columns that were added by
 * idempotent `ALTER TABLE` migrations in the legacy `lib/db/schema.js`
 * (employee_id, location, job_role).
 *
 * `role` is the PORTAL SELECTOR: 'admin' | 'learner' | 'trainer'. It is plain
 * TEXT in Postgres with no CHECK, so `trainer` (rbac.md decision 6) needed no
 * column migration. Permissions live in `roles`/`role_permissions`, not here.
 */
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    /**
     * The identity axis (spec §3.3): a user carries its own org. Backfilled
     * and set `NOT NULL` in the live database by `scripts/migrate-tenancy.mjs`
     * (spec §3.10) — this mirrors that, so an insert omitting it is now a
     * compile error rather than a runtime constraint violation.
     */
    organizationId: integer('organization_id').notNull(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull().unique(),
    password: text('password').notNull(),
    role: text('role', { enum: ['admin', 'learner', 'trainer'] })
      .notNull()
      .default('learner'),
    /**
     * The NAME of the person's Department, kept as a copy of
     * `organization_departments.name` for every existing reader (reports,
     * leaderboard, assign-by-department). Written in the same statement as
     * `department_id`, which is the real link (0079).
     */
    department: text('department'),
    /** Composite FK `(organization_id, department_id)` → organization_departments (0079). */
    departmentId: integer('department_id'),
    employeeId: text('employee_id'),
    /** Name copy of `organization_locations.name`; `location_id` is the link (0079). */
    location: text('location'),
    /** Composite FK `(organization_id, location_id)` → organization_locations (0079). */
    locationId: integer('location_id'),
    /**
     * HRIS ids (0080). `hubId` is the HRIS Hub's stable id for this employee,
     * the key a future HRMS sync matches on; `remoteId` is their id inside the
     * HR system itself. NULL for everyone not synced from an HRMS (manual and
     * bulk-imported people, trainers, platform admins). Unique per org when set.
     */
    hubId: text('hub_id'),
    remoteId: text('remote_id'),
    /**
     * HR fields an Admin changed on a synced person (0092). A HRIS Hub sync
     * never overwrites a field listed here; "Use HR value again" removes it.
     */
    hrisLockedFields: text('hris_locked_fields').array().notNull().default(sql`'{}'::text[]`),
    jobRole: text('job_role'),
    /**
     * Free text, and the person's own to edit (`0029`). No `manager_id`
     * beside it on purpose — there is no reporting line in this product, so
     * the column would render as "—" forever.
     */
    phone: text('phone'),
    /**
     * Optional profile picture (`0047`). NULL means none, and every surface
     * falls back to an anonymous silhouette. Holds a path this server stored
     * under /uploads/avatars/ — never a client-supplied URL; the write is
     * validated in AuthService.updateProfile.
     */
    avatarUrl: text('avatar_url'),
    /**
     * Who this person reports to. Nullable, self-referencing, ON DELETE SET
     * NULL — deleting a manager orphans their reports rather than deleting
     * them, which a CASCADE on a self-reference would do recursively.
     *
     * This is what Team Learning selects on since `0033`. The self-reference
     * is declared with a callback because the table is still being defined.
     */
    managerId: integer('manager_id'),
    /**
     * Seniority band — one of `JOB_LEVELS` in `common/workforce.ts`, or null
     * for a user nobody has set it on yet. Added by
     * `0018_workforce_and_activity_log.sql`.
     *
     * Free text in Postgres, closed by the DTO, for the same reason `role` is:
     * the set of values is a product decision that must not need a migration
     * to change. `job_role` beside it is genuinely free text and that is the
     * difference — this one is a reporting dimension, so its values have to
     * repeat across people.
     */
    jobLevel: text('job_level'),
    /**
     * Composite FK `(organization_id, job_level_id)` → organization_job_levels
     * (0103). The real link; `job_level` above is now the name copy, written
     * in the same statement and rewritten on a rename.
     */
    jobLevelId: integer('job_level_id'),
    /**
     * The org-scoped role that carries this user's permissions and row scope
     * (`specs/rbac.md` §3.4). Nullable here because
     * `0011_rbac_roles.sql` adds it nullable; `scripts/migrate-rbac.mjs`
     * backfills it, adds the composite FK to `roles (organization_id, id)` and
     * then sets it NOT NULL. Mirror that change here when it is applied.
     *
     * `role` above is NOT replaced by this. It remains the portal selector and
     * is written from the role's `portal`, which is what keeps every existing
     * `@Roles()` decorator and route-group layout working unchanged.
     */
    roleId: integer('role_id'),
    /**
     * This user's own token version (`specs/rbac.md` §3.6). Bumped when THEY
     * are moved to another role, so only they are signed out — as opposed to
     * `organizations.perm_version`, which is bumped when a role's permissions
     * change and signs the whole organization out.
     */
    permVersion: integer('perm_version').notNull().default(1),
    isActive: integer('is_active').notNull().default(1),
    /**
     * When a bulk-imported learner was recorded as owed a welcome email, and
     * NULL once one has been queued (0044). Written in the same INSERT as the
     * learner so the intent cannot be lost; the reconcile sweep (§10.33)
     * re-enqueues anything still set after a grace window.
     */
    welcomePendingSince: timestamp('welcome_pending_since', { withTimezone: true }),
    /**
     * When this person last made an authenticated request (0055). Powers the
     * Messages "Available" / "Active <relative> ago" presence dot. Updated on
     * ANY request, throttled by `PresenceInterceptor`, so it means "around
     * now", not "recently finished a lesson".
     */
    lastSeenAt: timestamp('last_seen_at', { mode: 'string', withTimezone: true }),
    /**
     * Which privacy-notice version this person accepted, and when (0057). NULL
     * means they have not consented to the CURRENT version — the app gates the
     * portals on it after login. Raising `CURRENT_PRIVACY_VERSION`
     * (common/consent.ts) re-prompts everyone with no backfill.
     */
    consentVersion: text('consent_version'),
    consentedAt: timestamp('consented_at', { mode: 'string', withTimezone: true }),
    // Retention (0063): when the account was deactivated (clock for the purge
    // sweep) and when its PII was anonymised (tombstone, so it is swept once).
    deactivatedAt: timestamp('deactivated_at', { mode: 'string', withTimezone: true }),
    anonymizedAt: timestamp('anonymized_at', { mode: 'string', withTimezone: true }),
    /** The learner's own leaderboard opt-out (0064). 0 = visible. */
    leaderboardHidden: integer('leaderboard_hidden').notNull().default(0),
    /** The learner's own weekly goal in minutes (0099). NULL = no weekly goal. */
    weeklyGoalMinutes: integer('weekly_goal_minutes'),
    /** The person's own language (0077). NULL = follow the organisation's default. */
    locale: text('locale'),
    createdAt: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_users_role_active').on(table.role, table.isActive),
    index('idx_users_department').on(table.department),
    // Retention sweep lookup (0063). The migration declares it partial
    // (WHERE is_active = 0 AND anonymized_at IS NULL); this documents intent.
    index('idx_users_retention').on(table.deactivatedAt),
    // Leading organization_id: the most selective predicate once tenancy is
    // live, and the leftmost prefix that supersedes idx_users_role_active
    // (spec §3.7). The single-column index above stays until the reviewed
    // drop in wave 3.
    // Counting holders per role, and listing an org's users by role.
    index('idx_users_org_role_id').on(table.organizationId, table.roleId),
    index('idx_users_org_role_active').on(
      table.organizationId,
      table.role,
      table.isActive,
    ),
    // The two Reports dimensions that filter and group on their own column.
    // `department` is already covered by idx_users_department above.
    index('idx_users_org_job_level').on(table.organizationId, table.jobLevel),
    // Team Learning's entire predicate. The migration declares it PARTIAL
    // (WHERE manager_id IS NOT NULL); Drizzle has no expression for that, and
    // the migration is what executes (§6.3).
    index('idx_users_manager').on(table.managerId),
    index('idx_users_org_location').on(table.organizationId, table.location),
    // Partial in the migration (WHERE ... IS NOT NULL), 0079.
    index('idx_users_org_department_id').on(table.organizationId, table.departmentId),
    index('idx_users_org_location_id').on(table.organizationId, table.locationId),
    // Partial in the migration (WHERE ... IS NOT NULL), 0103.
    index('idx_users_org_job_level_id').on(table.organizationId, table.jobLevelId),
    // Unique and partial (WHERE hub_id IS NOT NULL) in the migration, 0080.
    index('idx_users_org_hub_id').on(table.organizationId, table.hubId),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
