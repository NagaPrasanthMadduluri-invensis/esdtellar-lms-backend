import { Injectable } from '@nestjs/common';
import { and, eq, ne, sql } from 'drizzle-orm';

import type { RolePortal } from '@/common/permissions';
import { DatabaseService } from '@/database/database.service';
import { organizations, rolePermissions, roles, users } from '@/database/schema';

export interface OrganizationRow {
  id: number;
  name: string;
  slug: string;
  logoUrl: string | null;
  isPlatform: boolean;
  isActive: number;
  createdAt: string;
}

const ORGANIZATION_COLUMNS = {
  id: organizations.id,
  // Public UUID for URLs (/platform/organizations/:publicId), 0046.
  publicId: organizations.publicId,
  name: organizations.name,
  slug: organizations.slug,
  logoUrl: organizations.logoUrl,
  isPlatform: organizations.isPlatform,
  isActive: organizations.isActive,
  createdAt: organizations.createdAt,
};

/**
 * Deliberately NOT org-scoped, like `auth.repository.ts`: resolving the
 * platform organization's id is what makes `OrgScope` possible in the first
 * place, so it cannot depend on one. The rest of this file's methods are
 * platform-only CRUD over the `organizations` table itself and the creation of
 * a user during organization onboarding — both inherently precede or sit
 * outside any single org's scope, so the same absence of `OrgScope` is correct
 * here too, not a second exception.
 *
 * Listing an organization's roles used to live here as well. It was removed
 * rather than kept alongside `RolesRepository.list`: that method already
 * returns the same rows WITH each role's permissions, and two queries
 * answering "what roles does this org have" is how the platform page and the
 * admin page come to disagree about it.
 */
@Injectable()
export class OrganizationsRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /** The Learning Community toggle for one org (0049). Defaults on. */
  /** The leaderboard switch and name display (0064), for the settings screen. */
  async getLeaderboardSettings(
    id: number,
  ): Promise<{ enabled: number; nameDisplay: string }> {
    const rows = await this.db
      .select({
        enabled: organizations.leaderboardEnabled,
        nameDisplay: organizations.leaderboardNameDisplay,
      })
      .from(organizations)
      .where(eq(organizations.id, id));
    return rows[0] ?? { enabled: 1, nameDisplay: 'initial' };
  }

  /** The organisation's stored yearly hours goal (0099), or null for the default. */
  async getYearlyHoursGoal(id: number): Promise<number | null> {
    const rows = await this.db
      .select({ v: organizations.yearlyHoursGoal })
      .from(organizations)
      .where(eq(organizations.id, id));
    return rows[0]?.v ?? null;
  }

  /** The Company profile details (0103), as stored. */
  async getCompanyProfile(id: number) {
    const rows = await this.db
      .select({
        legalName: organizations.legalName,
        companySize: organizations.companySize,
        website: organizations.website,
        taxId: organizations.taxId,
        registeredAddress: organizations.registeredAddress,
        primaryPhone: organizations.primaryPhone,
        supportEmail: organizations.supportEmail,
        privacyEmail: organizations.privacyEmail,
        itEmail: organizations.itEmail,
        timeZone: organizations.timeZone,
        dateFormat: organizations.dateFormat,
        weekStart: organizations.weekStart,
        currency: organizations.currency,
        emailAccent: organizations.emailAccent,
        signInMessage: organizations.signInMessage,
        dueReminders: organizations.dueReminders,
      })
      .from(organizations)
      .where(eq(organizations.id, id));
    return rows[0] ?? null;
  }

  /** The organisation's LinkedIn Company Page ID (0081), or null. */
  async getLinkedInPageId(id: number): Promise<string | null> {
    const rows = await this.db
      .select({ v: organizations.linkedinPageId })
      .from(organizations)
      .where(eq(organizations.id, id));
    return rows[0]?.v ?? null;
  }

  /** The organisation's default language (0077). */
  async getDefaultLocale(id: number): Promise<string> {
    const rows = await this.db
      .select({ v: organizations.defaultLocale })
      .from(organizations)
      .where(eq(organizations.id, id));
    return rows[0]?.v ?? 'en';
  }

  async getCommunityEnabled(id: number): Promise<number> {
    const rows = await this.db
      .select({ v: organizations.communityEnabled })
      .from(organizations)
      .where(eq(organizations.id, id));
    return rows[0]?.v ?? 1;
  }

  /** The AI tutor switch (0124). Off when the row is missing. */
  async getAiTutorEnabled(id: number): Promise<number> {
    const rows = await this.db
      .select({ v: organizations.aiTutorEnabled })
      .from(organizations)
      .where(eq(organizations.id, id));
    return rows[0]?.v ?? 0;
  }

  async getAiAssistantEnabled(id: number): Promise<number> {
    const rows = await this.db
      .select({ v: organizations.aiAssistantEnabled })
      .from(organizations)
      .where(eq(organizations.id, id));
    return rows[0]?.v ?? 0;
  }

  async findPlatformOrganizationId(): Promise<number | null> {
    const rows = await this.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.isPlatform, true))
      .limit(1);

    return rows[0]?.id ?? null;
  }

  /**
   * Client offboarding state (0067): whether access is off, and when the
   * retention sweep may delete this organization's personal data.
   */
  async dataDeletionState(id: number): Promise<{
    id: number;
    name: string;
    is_platform: boolean;
    is_active: number;
    data_deletion_due_at: string | null;
    data_deleted_at: string | null;
  } | null> {
    const rows = await this.db.all<{
      id: number; name: string; is_platform: boolean; is_active: number;
      data_deletion_due_at: string | null; data_deleted_at: string | null;
    }>(sql`
      SELECT id, name, is_platform, is_active, data_deletion_due_at, data_deleted_at
        FROM organizations WHERE id = ${id}`);
    return rows[0] ?? null;
  }

  /** Set or clear the deletion date. Only ever this one column. */
  async setDataDeletionDue(id: number, dueAtIso: string | null): Promise<void> {
    await this.db.run(sql`
      UPDATE organizations SET data_deletion_due_at = ${dueAtIso} WHERE id = ${id}`);
  }

  async findById(id: number): Promise<OrganizationRow | null> {
    const rows = await this.db
      .select(ORGANIZATION_COLUMNS)
      .from(organizations)
      .where(eq(organizations.id, id))
      .limit(1);

    return rows[0] ?? null;
  }

  /**
   * Whether a slug is taken. `exceptId` excludes one org's own row, so a tenant
   * re-saving its unchanged identifier is not reported as a collision.
   */
  async slugExists(slug: string, exceptId?: number): Promise<boolean> {
    const rows = await this.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        exceptId
          ? and(eq(organizations.slug, slug), ne(organizations.id, exceptId))
          : eq(organizations.slug, slug),
      )
      .limit(1);

    return rows.length > 0;
  }

  /**
   * Creates an organization AND the roles it cannot function without, in one
   * transaction — `specs/rbac.md` §3.7.
   *
   * The seeding used to be missing entirely. §3.7 says
   * `createOrganization` seeds three system roles; the code only ever inserted
   * the `organizations` row, so every organization created through the platform
   * UI came up with ZERO roles. Since `users.role_id` is NOT NULL and a role
   * must belong to the same organization, that org could not be given a single
   * user — `POST /platform/organizations/:id/users` answered 404 "Role not
   * found" and there was no role to pick. A new tenant was unusable from the
   * moment it was created, and the only way in was a hand-written INSERT.
   *
   * `transaction` is what makes this safe, and it is a unit of work rather
   * than a business rule, so it belongs here and not in the service (§3.1). If
   * the roles fail to insert, the organization must not exist either: a
   * half-created tenant is exactly the state this method exists to prevent,
   * and it cannot be repaired by retrying, because the second attempt trips
   * the unique slug.
   *
   * The role definitions are PASSED IN, from `SYSTEM_ROLES` in the code
   * catalogue. This repository holds no opinion about which roles an
   * organization gets — that is policy, and policy lives with the catalogue.
   */
  async createWithSystemRoles(
    input: { name: string; slug: string },
    systemRoles: readonly {
      key: string;
      label: string;
      portal: string;
      scope: string;
      permissions: readonly string[];
    }[],
    /**
     * The tenant's FIRST ADMIN, created in the same transaction.
     *
     * Optional only so the original caller shape still compiles; the platform
     * console always passes one. An organization with no admin account is one
     * nobody can log into — it renders as a warning in the directory and is
     * not a state worth being able to reach by a half-finished form. Doing it
     * inside the transaction is what makes that guarantee real: there is no
     * window where the org exists and the account does not, and no
     * compensating delete to get wrong.
     */
    owner?: {
      firstName: string;
      lastName: string;
      email: string;
      passwordHash: string;
    },
  ): Promise<{ organization: OrganizationRow; owner: { id: number } | null }> {
    return this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(organizations)
        .values({ name: input.name, slug: input.slug })
        .returning(ORGANIZATION_COLUMNS);

      // The id of the role the owner will be given. Captured from the loop
      // rather than re-queried: the loop is the only thing that knows which
      // row each seed produced.
      let adminRoleId: number | null = null;

      for (const role of systemRoles) {
        const [row] = await tx
          .insert(roles)
          .values({
            organizationId: created.id,
            key: role.key,
            label: role.label,
            portal: role.portal as 'admin' | 'learner' | 'trainer',
            scope: role.scope as 'org' | 'department' | 'self',
            isSystem: true,
          })
          .returning({ id: roles.id });

        if (role.key === 'admin' && role.portal === 'admin') {
          adminRoleId = row.id;
        }

        if (role.permissions.length === 0) continue;
        // One multi-row INSERT per role, not one statement per permission
        // (`BACKEND_STRUCTURE.md` §7.1).
        await tx.insert(rolePermissions).values(
          role.permissions.map((permission) => ({
            roleId: row.id,
            permission,
          })),
        );
      }

      if (!owner) return { organization: created, owner: null };

      if (adminRoleId === null) {
        // Cannot happen with the shipped catalogue, and if the catalogue ever
        // changes shape this must abort rather than create a user with a null
        // role_id — `users.role_id` is NOT NULL and the insert would fail
        // anyway, but with a constraint error nobody can act on.
        throw new Error(
          'SYSTEM_ROLES contains no admin-portal "admin" role; cannot create the first admin',
        );
      }

      const [ownerRow] = await tx
        .insert(users)
        .values({
          organizationId: created.id,
          firstName: owner.firstName,
          lastName: owner.lastName,
          email: owner.email,
          password: owner.passwordHash,
          role: 'admin',
          roleId: adminRoleId,
        })
        .returning({ id: users.id });

      return { organization: created, owner: ownerRow };
    });
  }

  /**
   * Patch an organization.
   *
   * Only keys the caller actually SENT are written. `undefined` means "leave
   * it alone" and `null` means "clear it" — the distinction matters because
   * an edit form posting its whole object would otherwise wipe commercial
   * terms it never showed (§10.10 records the same trap on thumbnails).
   */
  async update(
    id: number,
    input: {
      name?: string;
      slug?: string;
      isActive?: number;
      industry?: string | null;
      region?: string | null;
      contactName?: string | null;
      contactEmail?: string | null;
      contactPhone?: string | null;
      contractStart?: string | null;
      contractEnd?: string | null;
      contractValue?: string | null;
      plan?: string | null;
      billingCycle?: string | null;
      notes?: string | null;
      logoUrl?: string | null;
      certificatePrefix?: string | null;
      certificateSignatoryName?: string | null;
      certificateSignatoryTitle?: string | null;
      communityEnabled?: number;
      aiTutorEnabled?: number;
      aiAssistantEnabled?: number;
      leaderboardEnabled?: number;
      leaderboardNameDisplay?: string;
      defaultLocale?: string;
      linkedinPageId?: string | null;
      yearlyHoursGoal?: number | null;
      legalName?: string | null;
      companySize?: string | null;
      website?: string | null;
      taxId?: string | null;
      registeredAddress?: string | null;
      primaryPhone?: string | null;
      supportEmail?: string | null;
      privacyEmail?: string | null;
      itEmail?: string | null;
      timeZone?: string;
      dateFormat?: string;
      weekStart?: string;
      currency?: string | null;
      emailAccent?: string | null;
      signInMessage?: string | null;
      dueReminders?: string;
    },
  ): Promise<OrganizationRow | null> {
    const values: Record<string, unknown> = {};
    if (input.yearlyHoursGoal !== undefined) values.yearlyHoursGoal = input.yearlyHoursGoal;
    if (input.linkedinPageId !== undefined) values.linkedinPageId = input.linkedinPageId;
    if (input.defaultLocale !== undefined) values.defaultLocale = input.defaultLocale;
    if (input.name !== undefined) values.name = input.name;
    if (input.slug !== undefined) values.slug = input.slug;
    if (input.communityEnabled !== undefined)
      values.communityEnabled = input.communityEnabled;
    if (input.aiTutorEnabled !== undefined)
      values.aiTutorEnabled = input.aiTutorEnabled;
    if (input.aiAssistantEnabled !== undefined)
      values.aiAssistantEnabled = input.aiAssistantEnabled;
    if (input.leaderboardEnabled !== undefined)
      values.leaderboardEnabled = input.leaderboardEnabled;
    if (input.leaderboardNameDisplay !== undefined)
      values.leaderboardNameDisplay = input.leaderboardNameDisplay;
    if (input.logoUrl !== undefined) values.logoUrl = input.logoUrl;
    if (input.certificatePrefix !== undefined)
      values.certificatePrefix = input.certificatePrefix;
    if (input.certificateSignatoryName !== undefined)
      values.certificateSignatoryName = input.certificateSignatoryName;
    if (input.certificateSignatoryTitle !== undefined)
      values.certificateSignatoryTitle = input.certificateSignatoryTitle;
    if (input.isActive !== undefined) values.isActive = input.isActive;
    for (const key of [
      'industry', 'region', 'contactName', 'contactEmail', 'contactPhone',
      'contractStart', 'contractEnd', 'contractValue', 'plan', 'billingCycle',
      'notes',
      // Company profile (0103).
      'legalName', 'companySize', 'website', 'taxId', 'registeredAddress',
      'primaryPhone', 'supportEmail', 'privacyEmail', 'itEmail', 'timeZone',
      'dateFormat', 'weekStart', 'currency', 'emailAccent', 'signInMessage',
      'dueReminders',
    ] as const) {
      if (input[key] !== undefined) values[key] = input[key];
    }

    /*
     * A patch that names nothing is a READ, not an error.
     *
     * Drizzle throws "No values to set" on an empty `.set()`, and the
     * exception filter correctly turns that into a bare 500 (§8.3) — so a
     * body whose every key the global `whitelist` pipe had stripped came back
     * as "Internal server error". That is reachable from a form that submits
     * with nothing changed, and it was how a tenant PATCH carrying only
     * platform-only fields answered: the fields were correctly ignored and
     * the response said the server had fallen over.
     */
    if (Object.keys(values).length === 0) {
      return this.findById(id);
    }

    const [updated] = await this.db
      .update(organizations)
      .set(values)
      .where(eq(organizations.id, id))
      .returning(ORGANIZATION_COLUMNS);

    return updated ?? null;
  }

  /**
   * Deliberately NOT scoped, mirroring `UsersRepository.emailExists`:
   * `users.email` stays globally UNIQUE (spec decision 1), so an address
   * already taken in ANY organization is unavailable here too. This
   * repository never had an `OrgScope` to take in the first place (see the
   * class doc), so unlike `UsersRepository` this is not a documented
   * exception inside an otherwise-scoped file — there is nothing to except it
   * from.
   */
  async emailExists(email: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    return rows.length > 0;
  }

  /**
   * Creates a user inside an organization, on a role that has already been
   * resolved — `specs/rbac.md` §3.9.
   *
   * This was `createAdmin`, hard-coding `role: 'admin'` and writing no
   * `role_id`. Once `migrate-rbac.mjs` set `users.role_id NOT NULL`, that
   * became a not-null violation surfacing as a 500, so organization
   * onboarding was broken from the moment RBAC landed (§3.4). Two things
   * changed: `roleId` is now required, and `role` is passed in as the
   * resolved role's `portal` rather than assumed — which is what lets a
   * super-admin create a trainer or a learner here and not only an admin.
   *
   * `role` and `role_id` are written together from ONE role row, so the
   * denormalisation cannot desync. `RolesService.assign` remains the only
   * method that MOVES a user between roles (§8.3); this one only ever creates.
   *
   * Writes directly into `users` rather than delegating to `UsersModule`:
   * `UsersRepository.createLearner` serves the org-scoped self-service flow
   * and takes an `OrgScope` shaped by the caller's own token, whereas
   * onboarding an organization is a platform concern that precedes it —
   * exactly like every other method in this file.
   *
   * `organizationId` is a plain parameter, never caller-suppliable: the
   * controller reads it from the route param, and the composite FK
   * `users_role_same_org` rejects a `roleId` from any other organization, so
   * this cannot plant a user in a tenant using another tenant's role.
   */
  async createUser(
    organizationId: number,
    input: {
      firstName: string;
      lastName: string;
      email: string;
      passwordHash: string;
      roleId: number;
      /** The role's `portal` — `users.role` stays the portal selector (§3.4). */
      role: RolePortal;
      /** The list entry: id is the link, name its copy (0079). */
      department: { id: number; name: string } | null;
      jobRole: string | null;
    },
  ) {
    const [created] = await this.db
      .insert(users)
      .values({
        organizationId,
        firstName: input.firstName,
        lastName: input.lastName,
        email: input.email,
        password: input.passwordHash,
        role: input.role,
        roleId: input.roleId,
        department: input.department?.name ?? null,
        departmentId: input.department?.id ?? null,
        jobRole: input.jobRole,
      })
      .returning({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        role: users.role,
        roleId: users.roleId,
        organizationId: users.organizationId,
        isActive: users.isActive,
        createdAt: users.createdAt,
      });

    return created;
  }
}
