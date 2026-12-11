import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { decryptSecret, encryptSecret } from '@/common/crypto/secret-box.util';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { ActivityService } from '@/modules/activity/activity.service';
import { AiClientService } from '@/modules/ai/ai-client.service';
import { fenceSystemPrompt, tenantTag } from '@/modules/ai/ai-tenant';
import { buildPlan, planCounts, type ListRef } from '@/modules/hris/hris-plan';
import { HrisRepository } from '@/modules/hris/hris.repository';
import { HrisService } from '@/modules/hris/hris.service';
import { SeatsService } from '@/modules/seats/seats.service';
import { UsersService } from '@/modules/users/users.service';

import type { ConnectHrDto, RunHrImportDto, SaveHrMatchesDto } from './dto/hr-integrations.dto';
import {
  analyse,
  catalogue,
  fieldMatches,
  LIST_KEYS,
  LMS_FIELDS,
  normalise,
  STATUS_LABELS,
  withoutSensitive,
  type CatalogueField,
  type ListKey,
  type ValueChoices,
} from './hr-mapping';
import { buildRequest, checkAnswer } from './hr-ai';
import { HrIntegrationsRepository, STAGED_MAX_DAYS, type HrConnectionRow } from './hr-integrations.repository';
import {
  HR_PROVIDERS,
  HR_STATUSES,
  HrError,
  hrProvider,
  toHrError,
  type HrConnectionInput,
  type HrProvider,
  type HrRecord,
  type HrStatus,
} from './providers';

/** How many names each preview list shows; the counts are always complete. */
const LIST_CAP = 500;
const SWEEP_MS = 60 * 60 * 1000;

/**
 * Import employees straight from an organization's HR system (0120; v2 brief
 * 2026-12-11-hrms-integrations-plan.md). The organization's own admin, with
 * manage_integrations, does every step:
 *
 *   connect (key tested, stored encrypted) -> read employees (background) ->
 *   match fields and values -> preview -> import.
 *
 * The plan and its writer are the HRIS Hub sync's (hris-plan.ts,
 * HrisService.applyPlan), so the owner's rules of 2026-12-02 hold: match by
 * HR id, else once by work email; an admin's edit is never overwritten; people
 * not started yet are skipped; new people only up to the seat limit; welcome
 * emails to new accounts only. Two differences, both owner decisions of
 * 2026-12-11: departments, locations and job levels must match the
 * organization's own lists (nothing is created), and leavers the admin ticks
 * are deactivated by the import.
 */
@Injectable()
export class HrIntegrationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HrIntegrationsService.name);
  private readonly encryptionKey: string;
  private readonly testBaseUrl: string;
  /** One import per organization at a time (single API process). */
  private readonly importing = new Set<number>();
  private sweep?: NodeJS.Timeout;

  constructor(
    private readonly config: ConfigService,
    private readonly repository: HrIntegrationsRepository,
    private readonly hrisRepository: HrisRepository,
    private readonly hris: HrisService,
    private readonly seats: SeatsService,
    private readonly users: UsersService,
    private readonly activity: ActivityService,
    private readonly ai: AiClientService,
  ) {
    this.encryptionKey = config.get<string>('hris.encryptionKey') ?? '';
    this.testBaseUrl = config.get<string>('hrIntegrations.testBaseUrl') ?? '';
  }

  /** Staged employee data is cleared after 7 days even if nobody comes back. */
  onModuleInit(): void {
    this.sweep = setInterval(() => void this.clearExpired(), SWEEP_MS);
    this.sweep.unref();
  }

  onModuleDestroy(): void {
    if (this.sweep) clearInterval(this.sweep);
  }

  async clearExpired(): Promise<number> {
    try {
      const n = await this.repository.clearExpiredStaged();
      if (n > 0) this.logger.log(`Cleared employee data read more than ${STAGED_MAX_DAYS} days ago for ${n} organization(s).`);
      return n;
    } catch (error) {
      this.logger.warn(`HR staged-data sweep failed: ${(error as Error).message}`);
      return 0;
    }
  }

  /* ── Overview and connection ────────────────────────────────────────── */

  async overview(scope: OrgScope) {
    const row = await this.repository.connection(scope.organizationId);
    return {
      can_store_keys: this.encryptionKey !== '',
      providers: Object.values(HR_PROVIDERS).map((p) => ({ id: p.id, name: p.name, fields: p.fields })),
      connection: row ? this.view(row) : null,
    };
  }

  private view(row: HrConnectionRow) {
    const provider = hrProvider(row.provider);
    return {
      provider: row.provider,
      provider_name: provider?.name ?? row.provider,
      account_name: row.account_name,
      summary: row.connected_summary,
      key_last4: row.key_last4,
      /** Non-secret settings, to prefill the form (subdomain, environment). */
      config: row.config ?? {},
      fetch: {
        state: row.fetch_state,
        started_at: row.fetch_started_at,
        error: row.fetch_state === 'failed' ? row.fetch_error : null,
      },
      staged: row.staged_at ? { count: row.staged_count ?? 0, read_at: row.staged_at, keep_days: STAGED_MAX_DAYS } : null,
      last_import: row.last_import_at ? { at: row.last_import_at, summary: row.last_import_summary } : null,
      connected_at: row.created_at,
    };
  }

  async connect(scope: OrgScope, actor: AuthenticatedUser, dto: ConnectHrDto) {
    this.assertCanStoreKeys();
    const provider = hrProvider(dto.provider);
    if (!provider) throw new UnprocessableEntityException('Choose BambooHR, Breathe HR or Workable.');
    const existing = await this.repository.connection(scope.organizationId);
    if (existing && existing.provider !== provider.id) {
      const other = hrProvider(existing.provider)?.name ?? existing.provider;
      throw new ConflictException({
        message: `${other} is already connected. Disconnect it before connecting ${provider.name}.`,
        code: 'HR_OTHER_PROVIDER',
      });
    }

    const raw: Record<string, string> = {};
    for (const f of provider.fields) {
      const v = dto.values?.[f.key];
      if (typeof v === 'string') raw[f.key] = v;
    }
    // A blank key keeps the saved one (changing only the subdomain, say).
    if (!raw.api_key?.trim() && existing) raw.api_key = this.decrypt(existing.credentials_enc).api_key ?? '';
    const checked = provider.normalise(raw);
    if (!checked.ok) {
      throw new UnprocessableEntityException({ message: Object.values(checked.errors)[0], errors: checked.errors });
    }

    let tested: { summary: string; accountName: string | null };
    try {
      tested = await provider.test(this.client(provider, checked.value), checked.value);
    } catch (error) {
      const e = toHrError(error, provider.name);
      throw new UnprocessableEntityException({ message: e.sentence, code: `HR_${e.code}` });
    }

    const key = checked.value.credentials.api_key;
    await this.repository.saveConnection(scope.organizationId, {
      provider: provider.id,
      credentialsEnc: encryptSecret(JSON.stringify(checked.value.credentials), this.encryptionKey),
      config: checked.value.config,
      keyLast4: key.slice(-4),
      accountName: tested.accountName,
      summary: tested.summary,
      createdBy: actor.userId ?? null,
    });
    if (!existing) {
      await this.activity.record(scope, {
        type: 'hr_connection.connected',
        detail: `Connected ${provider.name}${tested.accountName ? ` (${tested.accountName})` : ''}`,
        actor,
      });
    }
    return this.overview(scope);
  }

  async disconnect(scope: OrgScope, actor: AuthenticatedUser) {
    const row = await this.repository.connection(scope.organizationId);
    if (!row) return { ok: true };
    await this.repository.deleteConnection(scope.organizationId);
    await this.activity.record(scope, {
      type: 'hr_connection.removed',
      detail: `Disconnected ${hrProvider(row.provider)?.name ?? row.provider}. People already imported stay as they are.`,
      actor,
    });
    return { ok: true };
  }

  /* ── Reading employees (background) ─────────────────────────────────── */

  async startFetch(scope: OrgScope) {
    const row = await this.requireConnection(scope);
    this.assertCanStoreKeys();
    if (!(await this.repository.startFetch(scope.organizationId))) {
      throw new ConflictException({ message: 'Employees are already being read. This page updates when it is done.', code: 'HR_FETCH_RUNNING' });
    }
    void this.runFetch(scope.organizationId, row);
    return this.overview(scope);
  }

  private async runFetch(organizationId: number, row: HrConnectionRow): Promise<void> {
    const provider = hrProvider(row.provider);
    try {
      if (!provider) throw new Error(`Unknown provider ${row.provider}`);
      const conn = this.connInput(row);
      const records = withoutSensitive(await provider.employees(this.client(provider, conn), conn));
      await this.repository.finishFetch(organizationId, {
        stagedEnc: encryptSecret(JSON.stringify(records), this.encryptionKey),
        count: records.length,
        catalogue: catalogue(records),
      });
    } catch (error) {
      const view =
        error instanceof HrError
          ? error.view
          : { code: 'UNEXPECTED', title: 'Reading employees stopped unexpectedly', fix: 'Try again. If it happens again, contact Edstellar support.', who: 'Try again later' };
      if (!(error instanceof HrError)) this.logger.warn(`HR read failed for organization ${organizationId}: ${(error as Error).message}`);
      await this.repository.failFetch(organizationId, view).catch(() => undefined);
    }
  }

  /* ── Matching ───────────────────────────────────────────────────────── */

  private async matchState(scope: OrgScope) {
    const { row, provider, records } = await this.staged(scope);
    const cat = (row.field_catalogue as CatalogueField[] | null) ?? catalogue(records);
    const paths = new Set(cat.map((c) => c.path));
    const fields = fieldMatches(provider, paths, row.field_matches ?? {});
    const lists = await this.repository.lists(scope.organizationId);
    const result = analyse({ provider, records, fields, values: (row.value_matches ?? {}) as ValueChoices, lists });
    return { row, provider, records, cat, fields, lists, result };
  }

  async matching(scope: OrgScope) {
    const { row, records, cat, fields, lists, result } = await this.matchState(scope);
    const byKey = new Map(fields.map((f) => [f.key, f]));
    return {
      employees: records.length,
      read_at: row.staged_at,
      fields: LMS_FIELDS.map((f) => ({ ...f, from: byKey.get(f.key)?.from ?? null, origin: byKey.get(f.key)?.origin ?? 'none' })),
      catalogue: cat,
      values: {
        ...Object.fromEntries(
          LIST_KEYS.map((k) => [k, result.values[k].map((v) => ({ value: v.value, count: v.count, match: v.match ? { id: v.match.id, name: v.match.name } : null, origin: v.origin }))]),
        ),
        status: result.values.status,
      },
      lists,
      statuses: HR_STATUSES.map((s) => ({ value: s, label: STATUS_LABELS[s] })),
      problems: result.problems,
      health: result.health,
      ready: result.ready,
      ai_available: this.ai.isEnabled(),
    };
  }

  /**
   * AI suggestions for what is still unmatched (phase 2). The model sees field
   * names, fill rates, masked examples and the organization's own list names,
   * never a person's details (hr-ai.ts). Saves nothing: the admin accepts each
   * suggestion through PUT matching, which validates it like a manual choice.
   */
  async suggest(scope: OrgScope) {
    if (!this.ai.isEnabled()) {
      throw new ServiceUnavailableException({ message: 'AI suggestions are not switched on for this workspace.', code: 'HR_AI_OFF' });
    }
    const { provider, cat, fields, lists, result } = await this.matchState(scope);
    const input = { providerName: provider.name, catalogue: cat, fields, values: result.values, lists };
    const req = buildRequest(input);
    if (!req.open.fields.length && !req.open.values.length) return { fields: [], values: [], model: null };
    const model = this.config.get<string>('ai.hrModel') ?? this.ai.model;
    const answer = await this.ai.completeJson<Parameters<typeof checkAnswer>[1]>({
      system: fenceSystemPrompt(req.system),
      user: req.user,
      jsonSchema: { name: 'hr_matching', schema: req.schema },
      model,
      maxTokens: 4000,
      reasoningEffort: 'low',
    });
    if (answer === null) {
      this.logger.warn(`HR AI suggestions failed (${tenantTag(scope, 'hr-matching')})`);
      throw new ServiceUnavailableException({ message: "The AI didn't answer. Try again in a minute, or match the items yourself.", code: 'HR_AI_FAILED' });
    }
    return { ...checkAnswer(input, answer), model };
  }

  async saveMatching(scope: OrgScope, dto: SaveHrMatchesDto) {
    const { row, provider, records } = await this.staged(scope);
    const cat = (row.field_catalogue as CatalogueField[] | null) ?? catalogue(records);
    const paths = new Set(cat.map((c) => c.path));
    const fields: Record<string, string | null> = { ...(row.field_matches ?? {}) };
    const errors: Record<string, string> = {};

    for (const [key, from] of Object.entries(dto.fields ?? {})) {
      const def = LMS_FIELDS.find((f) => f.key === key);
      if (!def) {
        errors[key] = 'Unknown field.';
        continue;
      }
      if (from === null) {
        if (def.required) errors[key] = `${def.label} is needed: choose the HR field that holds it.`;
        else fields[key] = null;
      } else if (typeof from === 'string' && paths.has(from)) {
        fields[key] = from;
      } else {
        errors[key] = `${provider.name} does not send a field called "${String(from).slice(0, 80)}".`;
      }
    }

    const values = { ...(row.value_matches ?? {}) } as ValueChoices;
    const lists = await this.repository.lists(scope.organizationId);
    for (const [group, entries] of Object.entries(dto.values ?? {})) {
      if (group === 'status') {
        const next = { ...(values.status ?? {}) };
        for (const [value, status] of Object.entries(entries ?? {})) {
          const k = normalise(value);
          if (status === null) delete next[k];
          else if (HR_STATUSES.includes(status as HrStatus)) next[k] = status as HrStatus;
          else errors[`status.${value}`] = 'Choose working, on leave, not started yet or left.';
        }
        values.status = next;
      } else if ((LIST_KEYS as string[]).includes(group)) {
        const key = group as ListKey;
        const allowed = new Set(lists[key].map((e) => e.id));
        const next = { ...(values[key] ?? {}) };
        for (const [value, id] of Object.entries(entries ?? {})) {
          const k = normalise(value);
          if (id === null) delete next[k];
          else if (typeof id === 'number' && allowed.has(id)) next[k] = id;
          else errors[`${key}.${value}`] = 'Choose one of your organization\'s own entries.';
        }
        values[key] = next;
      } else {
        errors[group] = 'Unknown list.';
      }
    }

    if (Object.keys(errors).length > 0) {
      throw new UnprocessableEntityException({ message: Object.values(errors)[0], errors });
    }
    await this.repository.saveMatches(scope.organizationId, fields, values as Record<string, unknown>);
    return this.matching(scope);
  }

  /* ── Preview and import ─────────────────────────────────────────────── */

  async preview(scope: OrgScope) {
    const { plan, people } = await this.plan(scope);
    return { counts: planCounts(plan), plan: this.shownPlan(plan, people) };
  }

  async runImport(scope: OrgScope, actor: AuthenticatedUser, dto: RunHrImportDto) {
    const orgId = scope.organizationId;
    if (this.importing.has(orgId)) {
      throw new ConflictException({ message: 'An import for this organization is already running.', code: 'HR_IMPORT_RUNNING' });
    }
    this.importing.add(orgId);
    try {
      // Recomputed from the same staged read, so the import does what the
      // preview showed unless the organization changed in between.
      const { plan, people, provider } = await this.plan(scope);
      const result = await this.hris.applyPlan(orgId, plan, people);

      // Leavers: only those the admin ticked, only if still leavers now, only learners.
      const wanted = new Set(dto.deactivate_user_ids ?? []);
      const roles = new Map(people.map((p) => [p.id, p.role]));
      let deactivated = 0;
      const failed = [...result.failed];
      for (const l of plan.leavers) {
        if (!l.user_id || !wanted.has(l.user_id)) continue;
        if (roles.get(l.user_id) !== 'learner') {
          failed.push({ name: l.name, email: l.email, reason: 'Admins and trainers are not deactivated by an import. Do it in User management.' });
          continue;
        }
        try {
          await this.users.setActive(scope, l.user_id, false, actor);
          deactivated++;
        } catch (error) {
          this.logger.warn(`HR import: deactivating user ${l.user_id} failed: ${(error as Error).message}`);
          failed.push({ name: l.name, email: l.email, reason: 'Could not be deactivated.' });
        }
      }

      const summary = {
        ...planCounts(plan),
        ...result.counts,
        deactivated,
        leavers_kept: plan.leavers.length - deactivated,
        failed: failed.length,
      };
      await this.repository.saveImport(orgId, summary);
      await this.activity.record(scope, {
        type: 'hr_import.completed',
        detail: `From ${provider.name}: ${summary.created} added, ${summary.updated} updated, ${deactivated} deactivated${failed.length ? `, ${failed.length} not done` : ''}.`,
        actor,
      });
      return { summary, failed: failed.slice(0, LIST_CAP) };
    } finally {
      this.importing.delete(orgId);
    }
  }

  private async plan(scope: OrgScope) {
    const orgId = scope.organizationId;
    const { row, provider, records } = await this.staged(scope);
    const cat = (row.field_catalogue as CatalogueField[] | null) ?? catalogue(records);
    const fields = fieldMatches(provider, new Set(cat.map((c) => c.path)), row.field_matches ?? {});
    const lists = await this.repository.lists(orgId);
    const result = analyse({ provider, records, fields, values: (row.value_matches ?? {}) as ValueChoices, lists });
    if (!result.ready) {
      throw new UnprocessableEntityException({
        message: result.problems[0]?.message ?? 'Some fields or values still need matching.',
        code: 'HR_NOT_READY',
      });
    }

    const refs = (key: ListKey) => new Map<string, ListRef>(lists[key].map((e) => [String(e.id), { id: e.id, name: e.name }]));
    const [names, people, scopeSeats] = await Promise.all([
      this.repository.listNames(orgId),
      this.hrisRepository.people(orgId),
      this.seats.usage(scope),
    ]);
    const emails = [...new Set(result.employees.map((e) => (e.work_email ?? '').trim().toLowerCase()).filter(Boolean))];
    const emailsElsewhere = await this.hrisRepository.emailsElsewhere(orgId, emails);

    const plan = buildPlan({
      employees: result.employees,
      people,
      departments: refs('department'),
      locations: refs('location'),
      jobLevels: refs('job_level'),
      departmentNames: names.department,
      locationNames: names.location,
      jobLevelNames: names.job_level,
      emailsElsewhere,
      seatsRemaining: scopeSeats.remaining,
      skip: new Set(result.skipped),
      requireJobRole: true,
    });
    return { plan, people, provider };
  }

  private shownPlan(plan: ReturnType<typeof buildPlan>, people: { id: number; role?: string }[]) {
    const shown = this.hris.shown(plan);
    const roles = new Map(people.map((p) => [p.id, p.role]));
    return {
      ...shown,
      // Already in Spectra: first linked by work email this time, or re-synced
      // from an earlier import; and those already up to date (by name).
      linked_count: plan.update.filter((u) => u.link).length,
      resynced_count: plan.update.filter((u) => !u.link).length,
      unchanged_people: plan.unchanged_people.slice(0, LIST_CAP),
      leavers: plan.leavers.slice(0, LIST_CAP).map((l) => ({
        ...l,
        can_deactivate: !!l.user_id && roles.get(l.user_id) === 'learner',
      })),
      create: plan.create.slice(0, LIST_CAP).map((c) => ({
        name: `${c.first_name} ${c.last_name}`,
        email: c.email,
        department: c.department?.name ?? null,
        location: c.location?.name ?? null,
        job_level: c.job_level?.name ?? null,
        job_role: c.job_role,
      })),
    };
  }

  /* ── Helpers ────────────────────────────────────────────────────────── */

  private async requireConnection(scope: OrgScope): Promise<HrConnectionRow> {
    const row = await this.repository.connection(scope.organizationId);
    if (!row) throw new NotFoundException({ message: 'No HR system is connected.', code: 'HR_NOT_CONNECTED' });
    return row;
  }

  private async staged(scope: OrgScope): Promise<{ row: HrConnectionRow; provider: HrProvider; records: HrRecord[] }> {
    const row = await this.requireConnection(scope);
    const provider = hrProvider(row.provider);
    if (!provider) throw new NotFoundException('This HR system is no longer offered.');
    if (!row.staged_enc) {
      throw new ConflictException({
        message: row.last_import_at
          ? 'Read the employees again to match or import (employee data is cleared after each import).'
          : 'Read the employees from your HR system first.',
        code: 'HR_NOT_READ',
      });
    }
    let records: HrRecord[];
    try {
      records = JSON.parse(decryptSecret(row.staged_enc, this.encryptionKey)) as HrRecord[];
    } catch {
      throw new ConflictException({ message: 'The employee data read earlier can no longer be opened. Read the employees again.', code: 'HR_NOT_READ' });
    }
    return { row, provider, records };
  }

  private client(provider: HrProvider, conn: HrConnectionInput) {
    return provider.client(conn, this.testBaseUrl || undefined);
  }

  private connInput(row: HrConnectionRow): HrConnectionInput {
    return { credentials: this.decrypt(row.credentials_enc), config: row.config ?? {} };
  }

  private decrypt(stored: string): Record<string, string> {
    this.assertCanStoreKeys();
    try {
      return JSON.parse(decryptSecret(stored, this.encryptionKey)) as Record<string, string>;
    } catch {
      throw new UnprocessableEntityException({ message: 'The saved HR key can no longer be read. Connect again with the key.', code: 'HR_KEY_UNREADABLE' });
    }
  }

  private assertCanStoreKeys(): void {
    if (!this.encryptionKey) {
      throw new ServiceUnavailableException('HR connections cannot store keys on this server (no encryption key is set).');
    }
  }
}
