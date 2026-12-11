import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { organizations, users } from '@/database/schema';

/**
 * All `users` reads needed by authentication.
 *
 * Repositories are the only place that touches Drizzle. Services never build
 * queries, controllers never see a table — that seam is what makes the data
 * layer swappable and the services testable.
 *
 * Note every method selects an explicit column list. `SELECT *` (what the legacy
 * routes did) pulls the scrypt password hash into scope on every read, which is
 * how it ends up serialised into a response by accident.
 *
 * Deliberately NOT `OrgScope`d, unlike every other repository. Login resolves
 * a globally-unique email (`users.email UNIQUE`, spec decision 1) BEFORE any
 * scope exists — there is no JWT yet to mint one from. This is correct, not
 * an oversight: it is one of exactly two repositories a grep for `orgScope`
 * is expected to miss (the other is `platform-analytics.repository.ts`,
 * spec §4.3/acceptance criterion 6). Do not "fix" this by adding a scope
 * parameter that can never be supplied.
 */
@Injectable()
export class AuthRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /** Includes the password hash — used ONLY by the login credential check. */
  /**
   * The role, its permissions and the organization's current `perm_version` —
   * everything the token needs beyond identity (`specs/rbac.md` §3.6).
   *
   * One round trip: the permissions arrive aggregated rather than as a second
   * query per login. A user whose `role_id` is null (only possible before the
   * RBAC backfill) resolves to no permissions and the org's version, which is
   * a safe floor — they can still sign in, they simply hold nothing.
   */
  async findRoleContext(
    userId: number,
    organizationId: number,
  ): Promise<{
    roleId: number | null;
    scope: 'org' | 'department' | 'self';
    permissions: string[];
    permVersion: number;
    userPermVersion: number;
  }> {
    const rows = await this.db.all<{
      role_id: number | null;
      scope: string | null;
      permissions: string[] | null;
      perm_version: number;
      user_perm_version: number;
    }>(sql`
      SELECT u.role_id,
             r.scope,
             COALESCE(
               (SELECT array_agg(rp.permission ORDER BY rp.permission)
                  FROM role_permissions rp WHERE rp.role_id = u.role_id),
               ARRAY[]::text[]
             ) AS permissions,
             o.perm_version,
             u.perm_version AS user_perm_version
        FROM users u
        JOIN organizations o ON o.id = u.organization_id
        LEFT JOIN roles r ON r.id = u.role_id
       WHERE u.id = ${userId} AND u.organization_id = ${organizationId}
    `);
    const row = rows[0];
    return {
      roleId: row?.role_id ?? null,
      scope: (row?.scope as 'org' | 'department' | 'self') ?? 'self',
      permissions: row?.permissions ?? [],
      permVersion: Number(row?.perm_version ?? 1),
      userPermVersion: Number(row?.user_perm_version ?? 1),
    };
  }

  /**
   * Both token versions in one round trip, for `AuthGuard` — the
   * organization's (a role's permissions changed) and the user's own (they
   * were moved to a different role). `specs/rbac.md` §3.6.
   *
   * Returns null when the user is gone or deactivated, which the guard turns
   * into a 401 — so deactivating someone now ends their session on their next
   * request instead of when their token expires.
   */
  async findTokenVersions(
    userId: number,
    organizationId: number,
  ): Promise<{ orgVersion: number; userVersion: number } | null> {
    const rows = await this.db.all<{
      org_version: number;
      user_version: number;
    }>(sql`
      SELECT o.perm_version AS org_version, u.perm_version AS user_version
        FROM users u
        JOIN organizations o ON o.id = u.organization_id
       WHERE u.id = ${userId}
         AND u.organization_id = ${organizationId}
         AND u.is_active = 1
    `);
    const row = rows[0];
    return row
      ? {
          orgVersion: Number(row.org_version),
          userVersion: Number(row.user_version),
        }
      : null;
  }

  /**
   * Who an address belongs to — identity columns only, no credential.
   *
   * Deliberately NOT `findActiveByEmailWithSecret`, which would do the job
   * and is the wrong call. That method is named `...WithSecret` precisely
   * so the one place a scrypt hash enters scope is obvious at the call site
   * (§3.1), and pulling a password hash in to write a log line would make
   * that naming a lie the next reader has to check.
   *
   * It does NOT filter on `is_active`, unlike its neighbour: a deactivated
   * account attempting to sign in is a thing an admin wants recorded under
   * that person's name, not filed as an anonymous stranger.
   */
  async findIdentityByEmail(email: string) {
    const rows = await this.db
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        role: users.role,
        organizationId: users.organizationId,
      })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    return rows[0] ?? null;
  }

  async findActiveByEmailWithSecret(email: string) {
    const rows = await this.db
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        password: users.password,
        role: users.role,
        department: users.department,
        isActive: users.isActive,
        organizationId: users.organizationId,
        avatarUrl: users.avatarUrl,
        consentVersion: users.consentVersion,
        consentedAt: users.consentedAt,
        // Language (0077): the person's own choice and their org's default.
        locale: users.locale,
        orgDefaultLocale: organizations.defaultLocale,
      })
      .from(users)
      .innerJoin(organizations, eq(organizations.id, users.organizationId))
      .where(and(eq(users.email, email), eq(users.isActive, 1)))
      .limit(1);

    return rows[0] ?? null;
  }

  /**
   * The caller's own password hash, for `POST /api/auth/change-password`.
   *
   * Named `...WithSecret` like its sibling so the one method that pulls a
   * credential into scope is obvious at the call site (§3.1). Scoped by both
   * id and organization: the id comes from the verified JWT, and adding the
   * org predicate means a stale token cannot reach a row that has since been
   * moved to another tenant.
   */
  async findActiveByIdWithSecret(id: number, organizationId: number) {
    const rows = await this.db
      .select({ id: users.id, password: users.password })
      .from(users)
      .where(
        and(
          eq(users.id, id),
          eq(users.organizationId, organizationId),
          eq(users.isActive, 1),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async updateOwnPassword(
    id: number,
    organizationId: number,
    passwordHash: string,
  ): Promise<void> {
    await this.db
      .update(users)
      .set({ password: passwordHash })
      .where(and(eq(users.id, id), eq(users.organizationId, organizationId)));
  }

  async findActiveById(id: number) {
    const rows = await this.db
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        role: users.role,
        department: users.department,
        isActive: users.isActive,
        organizationId: users.organizationId,
        avatarUrl: users.avatarUrl,
        consentVersion: users.consentVersion,
        consentedAt: users.consentedAt,
        locale: users.locale,
        orgDefaultLocale: organizations.defaultLocale,
      })
      .from(users)
      .innerJoin(organizations, eq(organizations.id, users.organizationId))
      .where(and(eq(users.id, id), eq(users.isActive, 1)))
      .limit(1);

    return rows[0] ?? null;
  }

  /** Record that the caller accepted the current privacy notice (0057). */
  async recordConsent(userId: number, version: string): Promise<void> {
    await this.db
      .update(users)
      .set({ consentVersion: version, consentedAt: sql`now()` })
      .where(eq(users.id, userId));
  }

  /**
   * Everything the "My profile" dialog shows about the CALLER.
   *
   * Its own read rather than a widening of `findActiveById`: that one feeds
   * `/auth/me`, which the server-rendered shell calls on every navigation in
   * every portal, and it has no business paying for a role join and two
   * MAX() subqueries so that one dialog can show a "last active" date.
   *
   * `role_label` comes from the RBAC role, never `users.role` — the portal
   * selector collapses a Manager into `learner`, so the raw column would tell
   * a manager they are a learner (§10.12 records the same trap on the Manage
   * Users table).
   */
  async findProfile(userId: number) {
    const rows = await this.db.all<{
      id: number;
      first_name: string;
      last_name: string;
      email: string;
      role: 'admin' | 'learner' | 'trainer';
      role_label: string | null;
      department: string | null;
      employee_id: string | null;
      job_role: string | null;
      job_level: string | null;
      location: string | null;
      phone: string | null;
      avatar_url: string | null;
      leaderboard_hidden: number;
      locale: string | null;
      org_default_locale: string;
      is_active: number;
      organization_id: number;
      organization_name: string;
      created_at: string;
      last_active: string | null;
      manager_id: number | null;
      manager_first_name: string | null;
      manager_last_name: string | null;
    }>(sql`
      SELECT u.id, u.first_name, u.last_name, u.email, u.role,
             -- The person's manager (0099 "Share with my manager"): active and
             -- in the same organisation, or nothing.
             m.id AS manager_id, m.first_name AS manager_first_name,
             m.last_name AS manager_last_name,
             r.label AS role_label,
             u.department, u.employee_id, u.job_role, u.job_level,
             u.location, u.phone, u.avatar_url, u.leaderboard_hidden, u.is_active,
             u.locale, o.default_locale AS org_default_locale,
             u.organization_id, o.name AS organization_name,
             u.created_at,
             -- The same GREATEST(completion, attempt) the user directory
             -- uses. NOT created_at: that column once printed the join date
             -- under a "last activity" heading on every row, a date that was
             -- always wrong and never looked it.
             GREATEST(
               (SELECT MAX(c.completed_at) FROM user_lesson_completions c
                 WHERE c.user_id = u.id),
               (SELECT MAX(a.submitted_at) FROM user_assessment_attempts a
                 WHERE a.user_id = u.id)
             ) AS last_active
        FROM users u
        JOIN organizations o ON o.id = u.organization_id
        LEFT JOIN roles r    ON r.id = u.role_id
        LEFT JOIN users m    ON m.id = u.manager_id
                            AND m.organization_id = u.organization_id
                            AND m.is_active = 1
       WHERE u.id = ${userId}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * Write the caller's own editable fields.
   *
   * Takes an already-filtered set of columns. It cannot write `email`,
   * `department`, `role`, `role_id` or `is_active` because the DTO does not
   * carry them and this signature does not name them — the narrowness is the
   * safety, not a check somewhere upstream.
   */
  async updateProfile(
    userId: number,
    input: {
      firstName?: string;
      lastName?: string;
      phone?: string | null;
      jobRole?: string | null;
      /** The list entry, or null to clear: id is the link, name its copy (0103). */
      jobLevel?: { id: number; name: string } | null;
      /** The list entry, or null to clear: id is the link, name its copy (0079). */
      location?: { id: number; name: string } | null;
      avatarUrl?: string | null;
      leaderboardHidden?: number;
      locale?: string | null;
    },
  ) {
    const values: Record<string, unknown> = {};
    if (input.locale !== undefined) values.locale = input.locale;
    if (input.leaderboardHidden !== undefined) values.leaderboardHidden = input.leaderboardHidden;
    if (input.firstName !== undefined) values.firstName = input.firstName;
    if (input.lastName !== undefined) values.lastName = input.lastName;
    if (input.phone !== undefined) values.phone = input.phone;
    if (input.jobRole !== undefined) values.jobRole = input.jobRole;
    if (input.jobLevel !== undefined) {
      values.jobLevel = input.jobLevel?.name ?? null;
      values.jobLevelId = input.jobLevel?.id ?? null;
    }
    if (input.location !== undefined) {
      values.location = input.location?.name ?? null;
      values.locationId = input.location?.id ?? null;
    }
    if (input.avatarUrl !== undefined) values.avatarUrl = input.avatarUrl;
    if (Object.keys(values).length === 0) return;

    await this.db.update(users).set(values).where(eq(users.id, userId));
  }

  /**
   * The account a support session assumes when a platform admin opens a
   * tenant — the tenant's OWNER admin.
   *
   * Same derivation the tenant directory uses to name an account holder
   * (`platform-analytics.repository.ts` -> owner_admin): admin-PORTAL roles
   * only, the seeded is_system 'admin' role first, then oldest. One
   * definition, so the person you are told you will become is the person the
   * directory named on the card you clicked.
   *
   * Deliberately NOT org-scoped — this file never is (it resolves identity,
   * which precedes a scope), and the caller is behind @PlatformAdmin().
   */
  async findOwnerAdminForOrganization(organizationId: number) {
    const rows = await this.db.all<{
      id: number;
      first_name: string;
      last_name: string;
      email: string;
      role: 'admin' | 'learner' | 'trainer';
      department: string | null;
      is_active: number;
      organization_id: number;
    }>(sql`
      SELECT u.id, u.first_name, u.last_name, u.email, u.role,
             u.department, u.is_active, u.organization_id
        FROM users u
        JOIN roles r ON r.id = u.role_id
       WHERE u.organization_id = ${organizationId}
         AND u.is_active = 1
         AND r.portal = 'admin'
       ORDER BY (r.is_system AND r.key = 'admin') DESC, u.created_at, u.id
       LIMIT 1
    `);
    return rows[0] ?? null;
  }
}
