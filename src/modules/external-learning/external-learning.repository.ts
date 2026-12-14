import { Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';

import { DatabaseService } from '@/database/database.service';
import { orgScope, type OrgScope } from '@/database/org-scope';

export interface ExternalRow {
  id: number;
  title: string;
  kind: string;
  provider: string | null;
  url: string | null;
  minutes: number;
  completed_on: string;
  note: string | null;
  created_at: string;
}

const COLUMNS = sql`id, title, kind, provider, url, minutes, completed_on::text AS completed_on, note, created_at`;

/** Every query over `external_learning` (0130). ACTIVITY: the learner's own rows in their own org. */
@Injectable()
export class ExternalLearningRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  async list(scope: OrgScope, userId: number): Promise<ExternalRow[]> {
    return this.db.all<ExternalRow>(sql`
      SELECT ${COLUMNS} FROM external_learning e
       WHERE ${orgScope('e', scope)} AND e.user_id = ${userId}
       ORDER BY e.completed_on DESC, e.id DESC
    `);
  }

  async find(scope: OrgScope, userId: number, id: number): Promise<ExternalRow | null> {
    const rows = await this.db.all<ExternalRow>(sql`
      SELECT ${COLUMNS} FROM external_learning e
       WHERE e.id = ${id} AND ${orgScope('e', scope)} AND e.user_id = ${userId}
    `);
    return rows[0] ?? null;
  }

  async create(scope: OrgScope, userId: number, v: Omit<ExternalRow, 'id' | 'created_at'>): Promise<ExternalRow> {
    const rows = await this.db.all<ExternalRow>(sql`
      INSERT INTO external_learning (organization_id, user_id, title, kind, provider, url, minutes, completed_on, note)
      VALUES (${scope.organizationId}, ${userId}, ${v.title}, ${v.kind}, ${v.provider}, ${v.url},
              ${v.minutes}, ${v.completed_on}::date, ${v.note})
      RETURNING ${COLUMNS}
    `);
    return rows[0];
  }

  async update(scope: OrgScope, userId: number, id: number, v: Omit<ExternalRow, 'id' | 'created_at'>): Promise<ExternalRow | null> {
    const rows = await this.db.all<ExternalRow>(sql`
      UPDATE external_learning e
         SET title = ${v.title}, kind = ${v.kind}, provider = ${v.provider}, url = ${v.url},
             minutes = ${v.minutes}, completed_on = ${v.completed_on}::date, note = ${v.note},
             updated_at = now()
       WHERE e.id = ${id} AND ${orgScope('e', scope)} AND e.user_id = ${userId}
      RETURNING ${COLUMNS}
    `);
    return rows[0] ?? null;
  }

  async remove(scope: OrgScope, userId: number, id: number): Promise<boolean> {
    const rows = await this.db.all<{ id: number }>(sql`
      DELETE FROM external_learning e
       WHERE e.id = ${id} AND ${orgScope('e', scope)} AND e.user_id = ${userId}
      RETURNING id
    `);
    return rows.length > 0;
  }

  /** For the admin learner record: one learner's items, newest first. */
  async listForAdmin(scope: OrgScope, userId: number, limit = 50): Promise<ExternalRow[]> {
    const where: SQL = sql`${orgScope('e', scope)} AND e.user_id = ${userId}`;
    return this.db.all<ExternalRow>(sql`
      SELECT ${COLUMNS} FROM external_learning e WHERE ${where}
       ORDER BY e.completed_on DESC, e.id DESC LIMIT ${limit}
    `);
  }
}
