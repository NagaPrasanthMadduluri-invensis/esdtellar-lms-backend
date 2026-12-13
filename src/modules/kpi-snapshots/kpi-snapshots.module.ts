import { Module } from '@nestjs/common';

import { OrganizationsModule } from '@/modules/organizations/organizations.module';
import { ReportsModule } from '@/modules/reports/reports.module';

import { KpiSnapshotsRepository } from './kpi-snapshots.repository';
import { KpiSnapshotsService } from './kpi-snapshots.service';

/**
 * The nightly dashboard-figures record (0127). No controller: the worker
 * writes, and the Analytics endpoint reads the table through
 * InsightsRepository, so ReportsModule never imports this one (no cycle).
 */
@Module({
  imports: [ReportsModule, OrganizationsModule],
  providers: [KpiSnapshotsService, KpiSnapshotsRepository],
  exports: [KpiSnapshotsService],
})
export class KpiSnapshotsModule {}
