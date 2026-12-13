import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';

/** Writes `org_kpi_snapshots` (0127). Figures only, never learner rows. */
@Injectable()
export class KpiSnapshotsRepository {
  constructor(private readonly database: DatabaseService) {}

  /** Every live tenant. The platform organization has no learners of its own. */
  async organizationIds(): Promise<number[]> {
    const rows = await this.database.db.all<{ id: number }>(sql`
      SELECT id FROM organizations WHERE is_active = 1 AND is_platform = false ORDER BY id
    `);
    return rows.map((r) => Number(r.id));
  }

  /** One row per org per India day; a second run the same day overwrites it. */
  async upsert(
    organizationId: number,
    day: string,
    f: { totalLearners: number; completionRate: number; inProgress: number; overdue: number },
  ): Promise<void> {
    await this.database.db.run(sql`
      INSERT INTO org_kpi_snapshots (organization_id, day, total_learners, completion_rate, in_progress, overdue)
      VALUES (${organizationId}, ${day}::date, ${f.totalLearners}, ${f.completionRate}, ${f.inProgress}, ${f.overdue})
      ON CONFLICT (organization_id, day) DO UPDATE SET
        total_learners  = EXCLUDED.total_learners,
        completion_rate = EXCLUDED.completion_rate,
        in_progress     = EXCLUDED.in_progress,
        overdue         = EXCLUDED.overdue,
        recorded_at     = now()
    `);
  }
}
