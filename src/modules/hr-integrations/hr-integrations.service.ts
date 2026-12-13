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
import { buildPlan, planCounts, type HrisPlan, type HubEmployee, type ListRef, type LmsPerson } from '@/modules/hris/hris-plan';
import { HrisRepository } from '@/modules/hris/hris.repository';
import { HrisService } from '@/modules/hris/hris.service';
import { SeatsService } from '@/modules/seats/seats.service';
import { UsersService } from '@/modules/users/users.service';

import type { ConnectHrDto, RunHrImportDto, SaveHrMatchesDto, UploadHrFileDto } from './dto/hr-integrations.dto';
import { HrFileError, readExport } from './hr-file';
import {
  analyse,
  catalogue,
  fieldMatches,
  keepOnly,
  keptPaths,
  LIST_KEYS,
  LMS_FIELDS,
  normalise,
  STATUS_LABELS,
  withoutSensitive,
  type CatalogueField,
  type ListEntry,
  type ListKey,
  type ValueChoices,
} from './hr-mapping';
import { hrCatalogue, type HrCatalogueEntry } from './providers/catalogue';
import { buildRequest, checkAnswer, type AiFieldSuggestion, type AiValueSuggestion, type HrAiInput } from './hr-ai';

interface AiMatches {
  state: 'off' | 'failed' | 'done';
  at: string;
  model?: string | null;
  applied?: number;
  fields?: Record<string, { from: string; confidence: number; reason: string }>;
  values?: Record<string, Record<string, { value: string; match: unknown; confidence: number; reason: string }>>;
  suggestions?: { fields: AiFieldSuggestion[]; values: AiValueSuggestion[] };
}

/** Per-person values from the review table, keyed by HR record id. */
type Overrides = Record<string, { job_role?: string; department_id?: number; location_id?: number; job_level_id?: number }>;
/** Rows shown in the review table at most. */
const ROW_CAP = 2000;

/** Automatic AI matches at or above this confidence are applied; the rest are shown as suggestions. */
export const AUTO_APPLY = 0.75;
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
      catalogue: hrCatalogue().map((e) => this.catalogueView(e)),
      connection: row ? this.view(row) : null,
    };
  }

  /** One HR system for the screen: status, how it connects, and its ready-made mapping per Spectra field. */
  private catalogueView(e: HrCatalogueEntry) {
    return {
      id: e.id,
      name: e.name,
      status: e.status,
      note: e.note,
      export_help: e.exportHelp,
      mapping: LMS_FIELDS.map((f) => ({
        key: f.key,
        label: f.label,
        required: f.required,
        from: e.preset[f.key]?.[0] ?? null,
        custom: (e.custom ?? []).includes(f.key),
        lookup: e.lookups?.[f.key] ?? null,
      })),
    };
  }

  /** The field list saved with the read (every field's name and masked shape), else rebuilt. */
  private catalogueOf(row: HrConnectionRow, records: HrRecord[]): CatalogueField[] {
    const saved = row.field_catalogue as CatalogueField[] | null;
    return saved && saved.length && saved.every((c) => c.kind) ? saved : catalogue(records);
  }

  private view(row: HrConnectionRow) {
    const provider = hrProvider(row.provider);
    return {
      provider: row.provider,
      provider_name: provider?.name ?? row.provider,
      account_name: row.account_name,
      summary: row.connected_summary,
      key_last4: row.key_last4,
      /** 'api' or 'file' (an uploaded export: no key, nothing to read again). */
      source: row.source ?? 'api',
      file_name: row.source === 'file' ? (row.config?.file_name ?? null) : null,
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
    if (!provider) throw new UnprocessableEntityException('Choose one of the HR systems listed.');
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
    // A blank secret keeps the saved one (changing only the subdomain, say).
    if (existing && existing.source !== 'file') {
      const saved = this.decrypt(existing.credentials_enc);
      for (const f of provider.fields) if (f.secret && !raw[f.key]?.trim() && saved[f.key]) raw[f.key] = saved[f.key];
    }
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

    // The last four characters of the first secret (API key, client secret, webhook code).
    const firstSecret = provider.fields.find((f) => f.secret)?.key ?? 'api_key';
    const key = (checked.value.credentials[firstSecret] ?? '').replace(/\/+$/, '');
    await this.repository.saveConnection(scope.organizationId, {
      source: 'api',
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

  /**
   * Connect by file (owner 2026-12-12): an export from the HR system, read and
   * staged exactly like an API read (sanitising, minimisation, AI matching).
   * No key is stored; reading again means uploading a newer file.
   */
  async upload(scope: OrgScope, actor: AuthenticatedUser, dto: UploadHrFileDto) {
    this.assertCanStoreKeys();
    const provider = hrProvider(dto.provider);
    if (!provider) throw new UnprocessableEntityException('Choose one of the HR systems listed.');
    const existing = await this.repository.connection(scope.organizationId);
    if (existing && existing.provider !== provider.id) {
      const other = hrProvider(existing.provider)?.name ?? existing.provider;
      throw new ConflictException({ message: `${other} is already connected. Disconnect it before connecting ${provider.name}.`, code: 'HR_OTHER_PROVIDER' });
    }
    if (existing?.fetch_state === 'running') {
      throw new ConflictException({ message: 'Employees are already being read. This page updates when it is done.', code: 'HR_FETCH_RUNNING' });
    }
    const fileName = dto.file_name.trim().replace(/[\\/]/g, '_').slice(0, 120);
    let records: HrRecord[];
    try {
      records = readExport(provider, fileName, dto.content);
    } catch (error) {
      if (error instanceof HrFileError) throw new UnprocessableEntityException({ message: error.message, code: 'HR_BAD_FILE', errors: { file: error.message } });
      throw error;
    }
    await this.repository.saveConnection(scope.organizationId, {
      source: 'file',
      provider: provider.id,
      credentialsEnc: encryptSecret(JSON.stringify({}), this.encryptionKey),
      config: { file_name: fileName },
      keyLast4: '',
      accountName: null,
      summary: `${records.length.toLocaleString('en-GB')} ${records.length === 1 ? 'employee' : 'employees'} in ${fileName}.`,
      createdBy: actor.userId ?? null,
    });
    await this.activity.record(scope, {
      type: 'hr_connection.uploaded',
      detail: `Uploaded ${fileName} from ${provider.name}: ${records.length} ${records.length === 1 ? 'employee' : 'employees'}`,
      actor,
    });
    if (!(await this.repository.startFetch(scope.organizationId))) {
      throw new ConflictException({ message: 'Employees are already being read. This page updates when it is done.', code: 'HR_FETCH_RUNNING' });
    }
    const row = await this.requireConnection(scope);
    void this.stage(scope.organizationId, provider, row, records);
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
    if (row.source === 'file') {
      throw new ConflictException({ message: 'This HR system was connected with a file. Upload a newer export to read the employees again.', code: 'HR_FILE_SOURCE' });
    }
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
      await this.stage(organizationId, provider, row, await provider.employees(this.client(provider, conn), conn));
    } catch (error) {
      await this.readFailed(organizationId, error);
    }
  }

  /**
   * Stage what was read, from the API or a file: sanitise, list every field
   * name, AI matching, then keep only the fields Spectra uses (encrypted).
   */
  private async stage(organizationId: number, provider: HrProvider, row: HrConnectionRow, raw: HrRecord[]): Promise<void> {
    try {
      const records = withoutSensitive(raw);
      const cat = catalogue(records);
      // Automatic AI matching (0121) before the read is shown as done, so the
      // admin opens a screen that is already matched as far as it safely can be.
      // Best-effort: a failed AI call never fails the read.
      const auto = await this.autoMatch(organizationId, provider, records, cat, row).catch((e: Error) => {
        this.logger.warn(`HR AI matching failed for organization ${organizationId}: ${e.message}`);
        return null;
      });
      if (auto) await this.repository.saveAiMatches(organizationId, auto.fields, auto.values, auto.ai);
      // Data minimisation: keep only the fields Spectra uses (mapped, chosen by
      // the admin or the AI). The catalogue keeps every field's NAME so another
      // can be picked; picking one reads again (saveMatching).
      const kept = keepOnly(records, keptPaths(provider, (auto?.fields ?? row.field_matches ?? {}) as Record<string, string | null>));
      await this.repository.finishFetch(organizationId, {
        stagedEnc: encryptSecret(JSON.stringify(kept), this.encryptionKey),
        count: records.length,
        catalogue: cat,
      });
    } catch (error) {
      await this.readFailed(organizationId, error);
    }
  }

  private async readFailed(organizationId: number, error: unknown): Promise<void> {
    const view =
      error instanceof HrError
        ? error.view
        : { code: 'UNEXPECTED', title: 'Reading employees stopped unexpectedly', fix: 'Try again. If it happens again, contact Edstellar support.', who: 'Try again later' };
    if (!(error instanceof HrError)) this.logger.warn(`HR read failed for organization ${organizationId}: ${(error as Error).message}`);
    await this.repository.failFetch(organizationId, view).catch(() => undefined);
  }

  /* ── Matching ───────────────────────────────────────────────────────── */

  private async matchState(scope: OrgScope) {
    const { row, provider, records } = await this.staged(scope);
    const cat = this.catalogueOf(row, records);
    const paths = new Set(cat.map((c) => c.path));
    const fields = fieldMatches(provider, paths, row.field_matches ?? {});
    const lists = await this.repository.lists(scope.organizationId);
    const result = analyse({ provider, records, fields, values: (row.value_matches ?? {}) as ValueChoices, lists });
    return { row, provider, records, cat, fields, lists, result };
  }

  async matching(scope: OrgScope) {
    const { row, records, cat, fields, lists, result } = await this.matchState(scope);
    const byKey = new Map(fields.map((f) => [f.key, f]));
    const ai = (row.ai_matches ?? null) as AiMatches | null;
    // A choice is "ai" while it is still exactly what the AI set; once the
    // admin changes it, it is theirs.
    const fieldAi = (key: string, from: string | null) => {
      const a = ai?.fields?.[key];
      return a && from && a.from === from ? { confidence: a.confidence, reason: a.reason } : null;
    };
    const valueAi = (list: string, value: string, match: unknown) => {
      const a = ai?.values?.[list]?.[normalise(value)];
      if (!a || match === null) return null;
      const same = list === 'status' ? a.match === match : (a.match as { id: number } | null)?.id === (match as { id: number }).id;
      return same ? { confidence: a.confidence, reason: a.reason } : null;
    };
    const fieldRows = LMS_FIELDS.map((f) => {
      const from = byKey.get(f.key)?.from ?? null;
      const by = fieldAi(f.key, from);
      return { ...f, from, origin: by ? 'ai' : byKey.get(f.key)?.origin ?? 'none', ai: by };
    });
    const valueRow = (list: string) => (v: { value: string; count: number; match: unknown; origin: string | null }) => {
      const by = valueAi(list, v.value, v.match);
      return { ...v, origin: by ? 'ai' : v.origin, ai: by };
    };
    const lists_ = Object.fromEntries(
      LIST_KEYS.map((k) => [k, result.values[k].map((v) => valueRow(k)({ value: v.value, count: v.count, match: v.match ? { id: v.match.id, name: v.match.name } : null, origin: v.origin }))]),
    );
    const status = result.values.status.map((v) => valueRow('status')(v));
    // Less certain AI answers, only for what is still open.
    const openField = new Set(fieldRows.filter((f) => !f.from).map((f) => f.key));
    const openValue = new Set(
      [...LIST_KEYS.flatMap((k) => (lists_[k] as { value: string; match: unknown }[]).filter((v) => !v.match).map((v) => `${k}|${normalise(v.value)}`)),
       ...status.filter((v) => !v.match).map((v) => `status|${normalise(v.value)}`)],
    );
    return {
      employees: records.length,
      read_at: row.staged_at,
      fields: fieldRows,
      catalogue: cat,
      values: { ...lists_, status },
      ai: ai
        ? {
            state: ai.state,
            at: ai.at,
            model: ai.model ?? null,
            applied: ai.applied ?? 0,
            suggestions: {
              fields: (ai.suggestions?.fields ?? []).filter((f) => openField.has(f.key)),
              values: (ai.suggestions?.values ?? []).filter((v) => openValue.has(`${v.list}|${normalise(v.value)}`)),
            },
          }
        : null,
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
    const out = await this.askAi(input, tenantTag(scope, 'hr-matching'));
    if (out === null) {
      throw new ServiceUnavailableException({ message: "The AI didn't answer. Try again in a minute, or match the items yourself.", code: 'HR_AI_FAILED' });
    }
    return out;
  }

  private get aiModel(): string {
    return this.config.get<string>('ai.hrModel') ?? this.ai.model;
  }

  /** One AI matching call: checked suggestions, or null when the AI didn't answer. */
  private async askAi(input: HrAiInput, tag: string): Promise<{ fields: AiFieldSuggestion[]; values: AiValueSuggestion[]; model: string | null } | null> {
    const req = buildRequest(input);
    if (!req.open.fields.length && !req.open.values.length) return { fields: [], values: [], model: null };
    const answer = await this.ai.completeJson<Parameters<typeof checkAnswer>[1]>({
      system: fenceSystemPrompt(req.system),
      user: req.user,
      jsonSchema: { name: 'hr_matching', schema: req.schema },
      model: this.aiModel,
      maxTokens: 4000,
      reasoningEffort: 'low',
    });
    if (answer === null) {
      this.logger.warn(`HR AI matching got no answer (${tag})`);
      return null;
    }
    return { ...checkAnswer(input, answer), model: this.aiModel };
  }

  /**
   * Automatic AI matching after a read (owner, 2026-12-11: "add AI to map the
   * fields automatically"). Applies what the AI is at least AUTO_APPLY sure
   * of, only where the admin has made no choice (an admin's choice, "Don't
   * import" included, is never overwritten); keeps less certain answers as
   * suggestions. Every choice stays visible and changeable on the screen.
   */
  private async autoMatch(organizationId: number, provider: HrProvider, records: HrRecord[], cat: CatalogueField[], row: HrConnectionRow) {
    const savedFields = { ...(row.field_matches ?? {}) };
    const savedValues = JSON.parse(JSON.stringify(row.value_matches ?? {})) as ValueChoices;
    const at = new Date().toISOString();
    if (!this.ai.isEnabled() || records.length === 0) {
      return { fields: savedFields, values: savedValues as Record<string, unknown>, ai: { state: 'off', at } };
    }
    const fields = fieldMatches(provider, new Set(cat.map((c) => c.path)), savedFields);
    const lists = await this.repository.lists(organizationId);
    const result = analyse({ provider, records, fields, values: savedValues, lists });
    const input = { providerName: provider.name, catalogue: cat, fields, values: result.values, lists };
    const out = await this.askAi(input, `org=${organizationId} hr-auto-matching`);
    if (out === null) return { fields: savedFields, values: savedValues as Record<string, unknown>, ai: { state: 'failed', at } };

    const aiFields: Record<string, { from: string; confidence: number; reason: string }> = {};
    const aiValues: Record<string, Record<string, { value: string; match: unknown; confidence: number; reason: string }>> = {};
    const suggestions: { fields: AiFieldSuggestion[]; values: AiValueSuggestion[] } = { fields: [], values: [] };
    for (const f of out.fields) {
      if (f.key in savedFields) continue;
      if (f.confidence >= AUTO_APPLY) {
        savedFields[f.key] = f.from;
        aiFields[f.key] = { from: f.from, confidence: f.confidence, reason: f.reason };
      } else suggestions.fields.push(f);
    }
    for (const v of out.values) {
      const k = normalise(v.value);
      const group = (savedValues as Record<string, Record<string, unknown> | undefined>)[v.list] ?? {};
      if (k in group) continue;
      if (v.confidence >= AUTO_APPLY) {
        group[k] = v.list === 'status' ? v.match : (v.match as { id: number }).id;
        (savedValues as Record<string, unknown>)[v.list] = group;
        (aiValues[v.list] ??= {})[k] = { value: v.value, match: v.match, confidence: v.confidence, reason: v.reason };
      } else suggestions.values.push(v);
    }
    const applied = Object.keys(aiFields).length + Object.values(aiValues).reduce((n, g) => n + Object.keys(g).length, 0);
    return {
      fields: savedFields,
      values: savedValues as Record<string, unknown>,
      ai: { state: 'done', at, model: out.model, applied, fields: aiFields, values: aiValues, suggestions },
    };
  }

  async saveMatching(scope: OrgScope, dto: SaveHrMatchesDto) {
    const { row, provider, records } = await this.staged(scope);
    const cat = this.catalogueOf(row, records);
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
        if (def.required && !def.fillInReview) errors[key] = `${def.label} is needed: choose the HR field that holds it.`;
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
    // A newly chosen field whose values were not kept (minimisation): read the
    // employees again so they are. The screen follows the read as usual.
    const present = new Set(records.flatMap((r) => Object.keys(r.data)));
    const needs = Object.values(dto.fields ?? {}).some((p) => typeof p === 'string' && !present.has(p));
    if (needs && row.source === 'file') return { ...(await this.matching(scope)), needs_upload: true };
    if (needs && (await this.repository.startFetch(scope.organizationId))) {
      const fresh = await this.requireConnection(scope);
      void this.runFetch(scope.organizationId, fresh);
      return { ...(await this.matching(scope)), reading: true };
    }
    return this.matching(scope);
  }

  /* ── Preview and import ─────────────────────────────────────────────── */

  async preview(scope: OrgScope, rawOverrides?: unknown) {
    const { plan, people, employees, lists, overrides, provider } = await this.plan(scope, rawOverrides);
    const jobRoles = await this.repository.jobRoles(scope.organizationId);
    const hrTitles = employees.map((e) => (e.job_title ?? '').trim()).filter(Boolean);
    return {
      counts: planCounts(plan),
      plan: this.shownPlan(plan, people),
      rows: this.rows(plan, people, employees, lists, overrides, provider),
      job_roles: [...new Set([...jobRoles, ...hrTitles])].sort((a, b) => a.localeCompare(b)).slice(0, 300),
      lists,
    };
  }

  /**
   * The review table: one row per HR person with what the import does to them,
   * the values Spectra will hold, which mandatory values are missing, and what
   * the admin gave by hand. Leavers are rows too (with their LMS account).
   */
  private rows(plan: HrisPlan, people: LmsPerson[], employees: HubEmployee[], lists: Record<ListKey, ListEntry[]>, overrides: Overrides, provider: HrProvider) {
    type Outcome = { action: string; reason?: string; user_id?: number; changes?: unknown[]; kept?: string[] };
    const out = new Map<string, Outcome>();
    for (const c of plan.create) out.set(c.hub_id, { action: 'create' });
    for (const u of plan.update) out.set(u.hub_id, { action: u.link ? 'link' : 'update', user_id: u.user_id, changes: u.changes, kept: u.kept });
    for (const x of plan.unchanged_people) if (x.hub_id) out.set(x.hub_id, { action: 'unchanged', user_id: x.user_id, reason: x.reason });
    for (const x of plan.skipped_pending) if (x.hub_id) out.set(x.hub_id, { action: 'pending' });
    for (const x of plan.no_seat) if (x.hub_id) out.set(x.hub_id, { action: 'no_seat' });
    for (const x of plan.problems) if (x.hub_id) out.set(x.hub_id, { action: 'problem', reason: x.reason });
    for (const x of plan.leavers) if (x.hub_id) out.set(x.hub_id, { action: 'leaver', user_id: x.user_id });
    const role = new Map(people.map((p) => [p.id, p.role]));
    const named = (key: ListKey, id: string | null | undefined) => {
      if (!id) return null;
      const e = lists[key].find((x) => String(x.id) === String(id));
      return e ? { id: e.id, name: e.name } : null;
    };
    const nameOf = new Map(employees.map((e) => [e.id, `${e.first_name ?? ''} ${e.last_name ?? ''}`.trim() || e.display_name || null]));
    return employees.slice(0, ROW_CAP).map((e) => {
      const o = out.get(e.id) ?? { action: 'ignored' };
      const job = (e.job_title ?? '').trim() || null;
      const missing = [
        !(e.first_name ?? '').trim() ? 'first_name' : null,
        !(e.last_name ?? '').trim() ? 'last_name' : null,
        !(e.work_email ?? '').trim() ? 'email' : null,
        !job ? 'job_role' : null,
      ].filter((x): x is string => x !== null);
      return {
        hr_id: e.id,
        name: nameOf.get(e.id) ?? e.work_email ?? 'No name in HR',
        email: e.work_email ?? null,
        action: o.action,
        reason: o.reason ?? null,
        user_id: o.user_id ?? null,
        can_deactivate: o.action === 'leaver' && !!o.user_id && role.get(o.user_id) === 'learner',
        values: {
          employee_id: e.employee_number ?? null,
          job_role: job,
          department: named('department', e.department_id),
          location: named('location', e.location_id),
          job_level: named('job_level', e.job_level_id),
          manager: e.manager_id ? nameOf.get(e.manager_id) ?? null : null,
        },
        missing,
        given: Object.keys(overrides[e.id] ?? {}),
        changes: o.changes ?? [],
        kept: o.kept ?? [],
        provider: provider.id,
      };
    });
  }

  /** Checks the review table's per-person values: own organization's entries only. */
  private readOverrides(raw: unknown, lists: Record<ListKey, ListEntry[]>, ids: Set<string>): Overrides {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new UnprocessableEntityException({ message: 'Overrides must be an object.' });
    const out: Overrides = {};
    const errors: Record<string, string> = {};
    const own = (key: ListKey, v: unknown) => typeof v === 'number' && lists[key].some((e) => e.id === v);
    for (const [hubId, val] of Object.entries(raw as Record<string, unknown>).slice(0, 10000)) {
      if (!ids.has(hubId)) continue; // not in this read any more: ignore
      if (!val || typeof val !== 'object') continue;
      const v = val as Record<string, unknown>;
      const o: Overrides[string] = {};
      if (v.job_role !== undefined && v.job_role !== null) {
        const t = String(v.job_role).trim();
        if (!t || t.length > 120) errors[`${hubId}.job_role`] = 'A job role is 1 to 120 characters.';
        else o.job_role = t;
      }
      for (const [k, key] of [['department_id', 'department'], ['location_id', 'location'], ['job_level_id', 'job_level']] as const) {
        if (v[k] === undefined || v[k] === null) continue;
        if (own(key, v[k])) o[k] = v[k] as number;
        else errors[`${hubId}.${k}`] = "Choose one of your organization's own entries.";
      }
      if (Object.keys(o).length) out[hubId] = o;
    }
    if (Object.keys(errors).length) throw new UnprocessableEntityException({ message: Object.values(errors)[0], errors });
    return out;
  }

  async runImport(scope: OrgScope, actor: AuthenticatedUser, dto: RunHrImportDto) {
    return this.runImportWith(scope, actor, dto);
  }

  private async runImportWith(scope: OrgScope, actor: AuthenticatedUser, dto: RunHrImportDto) {
    const orgId = scope.organizationId;
    if (this.importing.has(orgId)) {
      throw new ConflictException({ message: 'An import for this organization is already running.', code: 'HR_IMPORT_RUNNING' });
    }
    this.importing.add(orgId);
    try {
      // Recomputed from the same staged read, so the import does what the
      // preview showed unless the organization changed in between.
      const { plan, people, provider, overrides } = await this.plan(scope, dto.overrides);
      const result = await this.hris.applyPlan(orgId, plan, people);

      // Values the admin gave in the review table: written and locked, so later imports keep them.
      const touched = new Set([...plan.create.map((c) => c.hub_id), ...plan.update.map((u) => u.hub_id), ...plan.unchanged_people.map((u) => u.hub_id ?? '')]);
      let given = 0;
      for (const [hubId, o] of Object.entries(overrides)) {
        if (!touched.has(hubId)) continue;
        const locks = [o.job_role !== undefined ? 'job_role' : null, o.department_id !== undefined ? 'department' : null, o.location_id !== undefined ? 'location' : null, o.job_level_id !== undefined ? 'job_level' : null].filter((x): x is string => !!x);
        if (await this.repository.applyOverride(orgId, hubId, o, locks)) given++;
      }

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
        given_by_hand: given,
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

  private async plan(scope: OrgScope, rawOverrides?: unknown) {
    const orgId = scope.organizationId;
    const { row, provider, records } = await this.staged(scope);
    const cat = this.catalogueOf(row, records);
    const fields = fieldMatches(provider, new Set(cat.map((c) => c.path)), row.field_matches ?? {});
    const lists = await this.repository.lists(orgId);
    const result = analyse({ provider, records, fields, values: (row.value_matches ?? {}) as ValueChoices, lists });
    if (!result.ready) {
      throw new UnprocessableEntityException({
        message: result.problems[0]?.message ?? 'Some fields or values still need matching.',
        code: 'HR_NOT_READY',
      });
    }

    // The admin's per-person values from the review table go into the records
    // before planning, so the plan (and a person without a job role in HR) sees them.
    const overrides = this.readOverrides(rawOverrides, lists, new Set(result.employees.map((e) => e.id)));
    const employees: HubEmployee[] = result.employees.map((e) => {
      const o = overrides[e.id];
      if (!o) return e;
      return {
        ...e,
        ...(o.job_role !== undefined ? { job_title: o.job_role } : {}),
        ...(o.department_id !== undefined ? { department_id: String(o.department_id) } : {}),
        ...(o.location_id !== undefined ? { location_id: String(o.location_id) } : {}),
        ...(o.job_level_id !== undefined ? { job_level_id: String(o.job_level_id) } : {}),
      };
    });

    const refs = (key: ListKey) => new Map<string, ListRef>(lists[key].map((e) => [String(e.id), { id: e.id, name: e.name }]));
    const [names, people, scopeSeats] = await Promise.all([
      this.repository.listNames(orgId),
      this.hrisRepository.people(orgId),
      this.seats.usage(scope),
    ]);
    const emails = [...new Set(employees.map((e) => (e.work_email ?? '').trim().toLowerCase()).filter(Boolean))];
    const emailsElsewhere = await this.hrisRepository.emailsElsewhere(orgId, emails);

    const plan = buildPlan({
      employees,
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
      // Direct HR imports store "<system>:<id>"; anything else came from the HRIS Hub.
      hubSource: (hubId) => {
        const system = hubId.includes(':') ? hrProvider(hubId.slice(0, hubId.indexOf(':'))) : null;
        return system?.name ?? (hubId.includes(':') ? null : 'the HRIS Hub');
      },
    });
    return { plan, people, provider, employees, lists, overrides };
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
