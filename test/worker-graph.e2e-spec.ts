/**
 * The worker's module graph resolves (no HTTP, no pg-boss start): every job
 * it schedules can be constructed, including the nightly KPI snapshots (0127),
 * which pull ReportsModule into the worker.
 */
import { Test } from '@nestjs/testing';

// pg-boss ships as ESM, which Jest does not load; the graph never starts it.
jest.mock('pg-boss', () => ({ PgBoss: class {} }));

import { PgBossService } from '@/modules/email/queue/pg-boss.service';
import { KpiSnapshotsService } from '@/modules/kpi-snapshots/kpi-snapshots.service';
import { WorkerModule } from '@/worker.module';

describe('worker module graph', () => {
  it('builds every scheduled job, the KPI snapshots included', async () => {
    const mod = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(PgBossService).useValue({})
      .compile();
    expect(mod.get(KpiSnapshotsService)).toBeInstanceOf(KpiSnapshotsService);
    await mod.close();
  });
});
