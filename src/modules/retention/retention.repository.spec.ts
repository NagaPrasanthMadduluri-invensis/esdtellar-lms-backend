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

describe('RetentionRepository: service requests', () => {
  it('purgeOrganization deletes messages, then requests, before closing the org', async () => {
    const { repo, statements } = make();
    await repo.purgeOrganization(7);
    const msgs = statements.findIndex((s) => s.startsWith('DELETE FROM service_request_messages'));
    const reqs = statements.findIndex((s) => s.startsWith('DELETE FROM service_requests'));
    const org = statements.findIndex((s) => s.startsWith('UPDATE organizations'));
    expect(msgs).toBeGreaterThan(-1);
    expect(reqs).toBeGreaterThan(msgs);
    expect(org).toBeGreaterThan(reqs);
    expect(statements[msgs]).toContain('organization_id');
  });

  it('anonymizeUser tombstones message authors and blanks request contacts', async () => {
    const { repo, statements } = make([
      {
        id: 3, organization_id: 7, first_name: 'Priya', last_name: 'Sharma',
        email: 'priya@acme.test', avatar_url: null,
      },
    ]);
    await repo.anonymizeUser(3);
    const msg = statements.find((s) => s.startsWith('UPDATE service_request_messages SET author_name'));
    const req = statements.find((s) => s.startsWith('UPDATE service_requests SET contact_name'));
    expect(msg).toContain('author_name');
    expect(msg).toContain('author_user_id');
    expect(req).toContain('contact_name');
    expect(req).toContain('contact_email');
    expect(req).toContain("'contact_phone'");
    expect(req).toContain('requested_by');
    expect(msg).toContain('organization_id');
    expect(req).toContain('organization_id');
    const usersUpdate = statements.findIndex((s) => s.startsWith('UPDATE users'));
    expect(statements.indexOf(req!)).toBeLessThan(usersUpdate);
  });

  it('anonymizeUser scrubs name and email from message bodies, notes, answers and training', async () => {
    const { repo, statements } = make([
      {
        id: 3, organization_id: 7, first_name: 'Priya', last_name: 'Sharma',
        email: 'priya@acme.test', avatar_url: null,
      },
    ]);
    await repo.anonymizeUser(3);
    const body = statements.find((s) => s.startsWith('UPDATE service_request_messages SET body'));
    const note = statements.find((s) => s.startsWith('UPDATE service_requests SET response_note'));
    expect(body).toContain('replace(');
    expect(body).toContain('strpos(');
    expect(body).toContain('organization_id');
    expect(note).toContain('answers::text');
    expect(note).toContain('training::text');
    expect(note).toContain('organization_id');
    const usersUpdate = statements.findIndex((s) => s.startsWith('UPDATE users'));
    expect(statements.indexOf(note!)).toBeLessThan(usersUpdate);
  });
});
