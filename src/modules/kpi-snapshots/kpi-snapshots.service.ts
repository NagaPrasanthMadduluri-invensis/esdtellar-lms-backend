import { Injectable, Logger } from '@nestjs/common';

import { createOrgScope } from '@/database/org-scope';
import { today } from '@/modules/learning-hours/periods';
import { OrganizationsService } from '@/modules/organizations/organizations.service';
import { AnalyticsService } from '@/modules/reports/analytics.service';

import { KpiSnapshotsRepository } from './kpi-snapshots.repository';

/**
 * Records each organization's dashboard figures for today (v2 dashboard
 * trends, owner 2026-12-13). Run by the worker late each India evening.
 *
 * ## Why this mints scopes
 *
 * `createOrgScope` is otherwise minted from a verified JWT. This job has no
 * request: it reads every tenant's OWN figures and writes them back under the
 * same tenant id, never across tenants, the same pattern xAPI uses for its
 * queued statements. Nothing it computes leaves the database.
 */
@Injectable()
export class KpiSnapshotsService {
  private readonly logger = new Logger(KpiSnapshotsService.name);

  constructor(
    private readonly repository: KpiSnapshotsRepository,
    private readonly analytics: AnalyticsService,
    private readonly organizations: OrganizationsService,
  ) {}

  /** Today's figures for every live tenant. One org failing never stops the rest. */
  async recordAll(): Promise<{ recorded: number; failed: number }> {
    const day = today();
    const platform = this.organizations.getPlatformOrganizationId();
    let recorded = 0;
    let failed = 0;
    for (const id of await this.repository.organizationIds()) {
      try {
        await this.recordOne(id, day, platform);
        recorded++;
      } catch (error) {
        failed++;
        this.logger.warn(`KPI snapshot for org ${id} failed: ${String(error)}`);
      }
    }
    return { recorded, failed };
  }

  async recordOne(organizationId: number, day = today(), platform = this.organizations.getPlatformOrganizationId()) {
    const figures = await this.analytics.headlineFigures(createOrgScope(organizationId, platform));
    await this.repository.upsert(organizationId, day, figures);
    return figures;
  }
}
