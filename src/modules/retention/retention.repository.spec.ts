import { PgDialect } from 'drizzle-orm/pg-core';

import { RetentionRepository } from './retention.repository';

/** Runs the repository against a fake transaction and records the SQL text. */
function make(selectRows: Record<string, unknown>[] = []) {
  const dialect = new PgDialect();
  const statements: string[] = [];
  const text = (q: any) => dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ').trim();
  const execute = async (q: any) => {
    const t = text(q);
    statements.push(t);
    return { rows: /^\s*(SELECT|DELETE .* RETURNING)/i.test(t) ? selectRows : [] };
  };
  const db = {
    all: jest.fn(async (q: any) => {
      statements.push(text(q));
      return selectRows;
    }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn({ execute }),
  };
  const repo = new RetentionRepository({ db } as any);
  return { repo, statements };
}

describe('RetentionRepository: scoring', () => {
  it('purgeOrganization deletes adjustments, rule versions and locks for the org', async () => {
    const { repo, statements } = make();
    await repo.purgeOrganization(7);
    for (const t of ['point_adjustments', 'scoring_rule_sets', 'scoring_locks']) {
      const i = statements.findIndex((s) => s.startsWith(`DELETE FROM ${t}`));
      expect(i).toBeGreaterThan(-1);
      expect(statements[i]).toContain('organization_id');
    }
  });

  it('anonymizeUser tombstones the adjustment reason and keeps the row', async () => {
    const { repo, statements } = make([
      { id: 3, organization_id: 7, first_name: 'Priya', last_name: 'Sharma', email: 'priya@x.com', avatar_url: null },
    ]);
    await repo.anonymizeUser(3);
    const upd = statements.find((s) => s.startsWith('UPDATE point_adjustments'));
    expect(upd).toBeDefined();
    expect(upd).toContain('reason');
    expect(statements.some((s) => s.startsWith('DELETE FROM point_adjustments'))).toBe(false);
  });

  it('anonymizeUser scrubs the name from other learners\' adjustment reasons in the org', async () => {
    const { repo, statements } = make([
      { id: 3, organization_id: 7, first_name: 'Priya', last_name: 'Sharma', email: 'priya@x.com', avatar_url: null },
    ]);
    await repo.anonymizeUser(3);
    const upds = statements.filter((s) => s.startsWith('UPDATE point_adjustments'));
    expect(upds.length).toBe(2);
    expect(upds[1]).toContain('replace(');
    expect(upds[1]).toContain('strpos(');
  });
});

