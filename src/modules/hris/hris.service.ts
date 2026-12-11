import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { hashPassword } from '@/common/crypto/password.util';
import { decryptSecret, encryptSecret } from '@/common/crypto/secret-box.util';
import { unknownPassword } from '@/common/crypto/unknown-password';
import { PasswordResetService } from '@/modules/auth/password-reset.service';
import { OrganizationsService } from '@/modules/organizations/organizations.service';
import { RolesService } from '@/modules/roles/roles.service';
import { SeatsService } from '@/modules/seats/seats.service';

import type { SaveHrisConnectionDto } from './dto/hris.dto';
import { HrisHubClient, type HubNamed } from './hris-hub.client';
import { buildPlan, planCounts, type HrisPlan, type HubEmployee, type ListRef } from './hris-plan';
import { HrisRepository, type ListEntryRow } from './hris.repository';

/** How many names each preview list shows; the counts are always complete. */
const LIST_CAP = 500;

/**
 * HR sync from the HRIS Hub (specs/hris-sync.md, 0092).
 *
 * The Platform admin connects an organization (Hub company id + that
 * company's API key), previews what a sync would do, and confirms it. Preview
 * and confirm compute the SAME plan (hris-plan.ts) from a fresh read of the
 * Hub, so confirming never applies a stale preview.
 */
@Injectable()
export class HrisService {
  private readonly logger = new Logger(HrisService.name);
  private readonly encryptionKey: string;
  /** One sync per organization at a time (single API process). */
  private readonly running = new Set<number>();

  constructor(
    config: ConfigService,
    private readonly repository: HrisRepository,
    private readonly hub: HrisHubClient,
    private readonly organizations: OrganizationsService,
    private readonly seats: SeatsService,
    private readonly roles: RolesService,
    private readonly passwordReset: PasswordResetService,
  ) {
    this.encryptionKey = config.get<string>('hris.encryptionKey') ?? '';
  }

  /* ── Connection ─────────────────────────────────────────────────────── */

  async status(organizationId: number) {
    await this.organizations.scopeFor(organizationId);
    const row = await this.repository.connection(organizationId);
    return {
      hub_configured: this.hub.configured,
      connection: row
        ? {
            hub_company_id: row.hub_company_id,
            hub_company_name: row.hub_company_name,
            api_key_last4: row.api_key_last4,
            last_synced_at: row.last_synced_at,
            last_sync_summary: row.last_sync_summary ?? null,
            updated_at: row.updated_at,
          }
        : null,
    };
  }

  /**
   * Save the connection, but only after the Hub accepts the key for that
   * company: a key that cannot read the company is refused here, with the
   * Hub's own explanation, rather than discovered at the first sync.
   */
  async connect(organizationId: number, dto: SaveHrisConnectionDto) {
    await this.organizations.scopeFor(organizationId);
    if (!this.encryptionKey) {
      throw new ServiceUnavailableException('HR sync cannot store keys on this server (no encryption key is set).');
    }
    const existing = await this.repository.connection(organizationId);
    const apiKey = dto.api_key?.trim() || (existing ? this.decrypt(existing.api_key_enc) : '');
    if (!apiKey) throw new UnprocessableEntityException('Enter the API key from the HRIS Hub.');

    const company = await this.hub.company(apiKey, dto.hub_company_id);
    await this.repository.saveConnection(organizationId, {
      hubCompanyId: dto.hub_company_id,
      hubCompanyName: company.name,
      apiKeyEnc: encryptSecret(apiKey, this.encryptionKey),
      apiKeyLast4: apiKey.slice(-4),
    });
    return this.status(organizationId);
  }

  async disconnect(organizationId: number) {
    await this.organizations.scopeFor(organizationId);
    await this.repository.deleteConnection(organizationId);
    return { ok: true };
  }

  /* ── Preview and sync ───────────────────────────────────────────────── */

  async preview(organizationId: number) {
    const { plan } = await this.plan(organizationId, false);
    return { counts: planCounts(plan), plan: this.shown(plan) };
  }

  async sync(organizationId: number) {
    if (this.running.has(organizationId)) {
      throw new ConflictException('A sync for this organization is already running.');
    }
    this.running.add(organizationId);
    try {
      return await this.apply(organizationId);
    } finally {
      this.running.delete(organizationId);
    }
  }

  private async apply(organizationId: number) {
    const { plan, people } = await this.plan(organizationId, true);
    const result = await this.applyPlan(organizationId, plan, people);
    const summary = { ...planCounts(plan), ...result.counts };
    await this.repository.saveSyncResult(organizationId, summary);
    return { summary, failed: result.failed, plan: this.shown(plan) };
  }

  /**
   * Write a plan: updates and first-time links, new learners (each owed a
   * welcome email), then managers once everyone exists. Shared with the
   * direct HR import (modules/hr-integrations, 0120), which builds its plan
   * from its own HR read. Every department, location and job level in the
   * plan must already have an id.
   */
  async applyPlan(organizationId: number, plan: HrisPlan, people: { id: number; hub_id: string | null }[]) {
    const scope = await this.organizations.scopeFor(organizationId);
    const failed: { name: string; email: string | null; reason: string }[] = [];

    // Hub employee id -> LMS user id, for the manager pass.
    const userByHub = new Map<string, number>();
    for (const p of people) if (p.hub_id) userByHub.set(p.hub_id, p.id);

    // 1. Updates (and first-time links).
    let updated = 0;
    for (const u of plan.update) {
      try {
        await this.repository.updatePerson(organizationId, u.user_id, {
          hubId: u.hub_id,
          remoteId: u.remote_id,
          firstName: u.set.first_name,
          lastName: u.set.last_name,
          email: u.set.email,
          department: u.set.department === undefined ? undefined : this.materialized(u.set.department),
          location: u.set.location === undefined ? undefined : this.materialized(u.set.location),
          jobLevel: u.set.job_level === undefined ? undefined : this.materialized(u.set.job_level),
          jobRole: u.set.job_role,
          employeeId: u.set.employee_id,
        });
        userByHub.set(u.hub_id, u.user_id);
        updated++;
      } catch (error) {
        this.logger.warn(`HR sync: update of user ${u.user_id} failed: ${(error as Error).message}`);
        failed.push({ name: u.name, email: u.email, reason: 'Could not be updated (the email may now be taken).' });
      }
    }

    // 2. New people, as learners, each owed a welcome email.
    const welcome: { id: number; email: string; organizationId: number; firstName: string }[] = [];
    if (plan.create.length > 0) {
      const learnerRole = await this.roles.roleByKey(scope, 'learner');
      for (const c of plan.create) {
        try {
          // Sequential on purpose: scrypt runs on the thread pool, and hashing
          // every row at once would starve other requests (§10.30).
          const passwordHash = await hashPassword(unknownPassword());
          const id = await this.repository.createPerson(organizationId, {
            firstName: c.first_name,
            lastName: c.last_name,
            email: c.email,
            passwordHash,
            employeeId: c.employee_id,
            jobRole: c.job_role,
            department: this.materialized(c.department),
            location: this.materialized(c.location),
            jobLevel: c.job_level === undefined ? undefined : this.materialized(c.job_level),
            roleId: learnerRole.id,
            role: learnerRole.portal,
            hubId: c.hub_id,
            remoteId: c.remote_id,
          });
          userByHub.set(c.hub_id, id);
          welcome.push({ id, email: c.email, organizationId, firstName: c.first_name });
        } catch (error) {
          this.logger.warn(`HR sync: create failed: ${(error as Error).message}`);
          failed.push({ name: `${c.first_name} ${c.last_name}`, email: c.email, reason: 'Could not be created (the email may now be taken).' });
        }
      }
    }

    // 3. Managers, now that everyone exists. A manager not in the LMS leaves
    //    the person's current manager as it is.
    const pairs: { userId: number; managerId: number | null }[] = [];
    for (const m of plan.managers) {
      const userId = userByHub.get(m.hub_id);
      if (userId === undefined) continue;
      if (m.manager_hub_id === null) {
        pairs.push({ userId, managerId: null });
        continue;
      }
      const managerId = userByHub.get(m.manager_hub_id);
      if (managerId === undefined || managerId === userId) continue;
      pairs.push({ userId, managerId });
    }
    await this.repository.setManagers(organizationId, pairs);

    // 4. Welcome emails. Never throws (§8.4); the accounts are committed.
    const welcomeQueued = welcome.length > 0 ? await this.passwordReset.sendWelcomeMany(welcome) : 0;

    return {
      counts: { created: welcome.length, updated, failed: failed.length, welcome_emails_queued: welcomeQueued },
      failed,
    };
  }

  /**
   * Read the Hub and the organization, and build the plan. With
   * `materialize`, departments and locations the Hub names are added to (or
   * linked in) the organization's lists first, so the plan carries real ids.
   */
  private async plan(organizationId: number, materialize: boolean) {
    const scope = await this.organizations.scopeFor(organizationId);
    const conn = await this.repository.connection(organizationId);
    if (!conn) throw new NotFoundException('This organization is not connected to the HRIS Hub.');
    const apiKey = this.decrypt(conn.api_key_enc);

    const [employees, hubDepartments, hubLocations] = await Promise.all([
      this.hub.employees(apiKey, conn.hub_company_id),
      this.hub.departments(apiKey, conn.hub_company_id),
      this.hub.locations(apiKey, conn.hub_company_id),
    ]);

    // Only lists that a current employee actually uses.
    const current = employees.filter((e) => !e.remote_was_deleted && (e.employment_status ?? '').toUpperCase() !== 'INACTIVE');
    const usedDepartments = new Set(current.map((e) => e.department_id).filter((x): x is string => !!x));
    const usedLocations = new Set(current.map((e) => e.location_id).filter((x): x is string => !!x));

    const [lmsDepartments, lmsLocations] = await Promise.all([
      this.repository.departments(organizationId),
      this.repository.locations(organizationId),
    ]);
    const departments = await this.resolveList(
      hubDepartments, usedDepartments, lmsDepartments, materialize,
      (name, hubId, remoteId) => this.repository.upsertDepartment(organizationId, name, hubId, remoteId),
    );
    const locations = await this.resolveList(
      hubLocations, usedLocations, lmsLocations, materialize,
      (name, hubId, remoteId) => this.repository.upsertLocation(organizationId, name, hubId, remoteId),
    );
    const [departmentNames, locationNames] = await Promise.all([
      this.repository.departments(organizationId),
      this.repository.locations(organizationId),
    ]).then(([d, l]) => [new Map(d.map((x) => [x.id, x.name])), new Map(l.map((x) => [x.id, x.name]))]);

    const people = await this.repository.people(organizationId);
    const hubEmails = employees.map((e) => (e.work_email ?? '').trim().toLowerCase()).filter(Boolean);
    const [emailsElsewhere, usage] = await Promise.all([
      this.repository.emailsElsewhere(organizationId, [...new Set(hubEmails)]),
      this.seats.usage(scope),
    ]);

    const plan = buildPlan({
      employees: employees as HubEmployee[],
      people,
      departments,
      locations,
      departmentNames,
      locationNames,
      emailsElsewhere,
      seatsRemaining: usage.remaining,
    });
    return { plan, people };
  }

  /**
   * Map each Hub department/location an employee uses to an LMS entry: by
   * Hub id, else by name (then linked), else new. Inactive entries the Hub
   * still uses are switched back on when applying.
   */
  private async resolveList(
    hubItems: HubNamed[],
    used: Set<string>,
    lms: ListEntryRow[],
    materialize: boolean,
    upsert: (name: string, hubId: string, remoteId: string | null) => Promise<{ id: number; name: string }>,
  ): Promise<Map<string, ListRef>> {
    const byHub = new Map(lms.filter((x) => x.hub_id).map((x) => [x.hub_id as string, x]));
    const byName = new Map(lms.map((x) => [x.name.trim().toLowerCase(), x]));
    const out = new Map<string, ListRef>();
    for (const item of hubItems) {
      if (!used.has(item.id)) continue;
      const hubName = (item.name ?? '').trim();
      const existing = byHub.get(item.id) ?? (hubName ? byName.get(hubName.toLowerCase()) : undefined);
      if (!existing && !hubName) continue; // nothing to call it: leave people's value alone
      const linked = existing?.hub_id === item.id && existing.is_active === 1;
      if (materialize && !linked) {
        const row = await upsert(existing?.name ?? hubName, item.id, item.remote_id ?? null);
        out.set(item.id, { id: row.id, name: row.name });
      } else if (existing) {
        out.set(item.id, { id: existing.id, name: existing.name });
      } else {
        out.set(item.id, { id: null, name: hubName });
      }
    }
    return out;
  }

  private materialized(ref: ListRef | null): { id: number; name: string } | null {
    if (!ref) return null;
    if (ref.id === null) throw new Error(`HR sync: list entry "${ref.name}" was not created`);
    return { id: ref.id, name: ref.name };
  }

  /** The plan as the screen shows it: no internal fields, lists capped. */
  shown(plan: HrisPlan) {
    return {
      create: plan.create.slice(0, LIST_CAP).map((c) => ({
        name: `${c.first_name} ${c.last_name}`,
        email: c.email,
        department: c.department?.name ?? null,
        location: c.location?.name ?? null,
        job_role: c.job_role,
      })),
      update: plan.update.slice(0, LIST_CAP).map((u) => ({
        user_id: u.user_id,
        name: u.name,
        email: u.email,
        link: u.link,
        changes: u.changes,
        kept: u.kept,
        notes: u.notes,
      })),
      manager_changes: plan.manager_changes.slice(0, LIST_CAP),
      skipped_pending: plan.skipped_pending.slice(0, LIST_CAP),
      leavers: plan.leavers.slice(0, LIST_CAP),
      no_seat: plan.no_seat.slice(0, LIST_CAP),
      problems: plan.problems.slice(0, LIST_CAP),
      new_departments: plan.new_departments,
      new_locations: plan.new_locations,
    };
  }

  private decrypt(stored: string): string {
    if (!this.encryptionKey) {
      throw new ServiceUnavailableException('HR sync cannot read stored keys on this server (no encryption key is set).');
    }
    try {
      return decryptSecret(stored, this.encryptionKey);
    } catch {
      throw new UnprocessableEntityException('The saved HRIS Hub key can no longer be read. Enter the key again.');
    }
  }
}
