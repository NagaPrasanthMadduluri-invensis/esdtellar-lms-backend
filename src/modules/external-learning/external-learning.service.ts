import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';
import { localDay } from '@/tz';

import {
  EXTERNAL_LIMITS,
  type CreateExternalLearningDto,
  type UpdateExternalLearningDto,
} from './external-learning.dto';
import { ExternalLearningRepository, type ExternalRow } from './external-learning.repository';

/** The label every hours view gives these minutes. */
export const EXTERNAL_SOURCE_LABEL = 'Learning done elsewhere';

/** `day` moved by `n` days, on UTC midnights so no zone can move it. */
function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A real calendar day (2026-02-30 is not). */
function isRealDay(day: string): boolean {
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

export const shapeExternal = (r: ExternalRow) => ({
  id: Number(r.id),
  title: r.title,
  kind: r.kind,
  provider: r.provider ?? null,
  url: r.url ?? null,
  minutes: Number(r.minutes),
  completed_on: String(r.completed_on).slice(0, 10),
  note: r.note ?? null,
  created_at: r.created_at,
});

/**
 * Learning done elsewhere, self-reported (0130). The minutes count as
 * learning time (learning-hours `lessonSource`, source 'external') and the
 * day as a learning day for the streak. No approval step in this version.
 */
@Injectable()
export class ExternalLearningService {
  constructor(private readonly repository: ExternalLearningRepository) {}

  /** Not in the future, not more than 365 India days back. */
  private assertDay(day: string) {
    const today = localDay();
    const earliest = addDays(today, -EXTERNAL_LIMITS.max_days_back);
    if (!isRealDay(day)) {
      throw new BadRequestException('completed_on must be a date (YYYY-MM-DD)');
    }
    if (day > today) throw new BadRequestException('completed_on cannot be in the future');
    if (day < earliest) {
      throw new BadRequestException(`completed_on cannot be more than ${EXTERNAL_LIMITS.max_days_back} days ago`);
    }
  }

  async list(scope: OrgScope, userId: number) {
    const rows = await this.repository.list(scope, userId);
    return {
      items: rows.map(shapeExternal),
      limits: { max_minutes_per_item: EXTERNAL_LIMITS.max_minutes_per_item, max_days_back: EXTERNAL_LIMITS.max_days_back },
    };
  }

  async create(scope: OrgScope, userId: number, dto: CreateExternalLearningDto) {
    this.assertDay(dto.completed_on);
    const row = await this.repository.create(scope, userId, {
      title: dto.title,
      kind: dto.kind,
      provider: dto.provider ?? null,
      url: dto.url ?? null,
      minutes: dto.minutes,
      completed_on: dto.completed_on,
      note: dto.note ?? null,
    });
    return { item: shapeExternal(row) };
  }

  async update(scope: OrgScope, userId: number, id: number, dto: UpdateExternalLearningDto) {
    const current = await this.repository.find(scope, userId, id);
    if (!current) throw new NotFoundException('Item not found');
    const next = {
      title: dto.title ?? current.title,
      kind: dto.kind ?? current.kind,
      provider: dto.provider === undefined ? current.provider : dto.provider,
      url: dto.url === undefined ? current.url : dto.url,
      minutes: dto.minutes ?? Number(current.minutes),
      completed_on: dto.completed_on ?? String(current.completed_on).slice(0, 10),
      note: dto.note === undefined ? current.note : dto.note,
    };
    if (dto.completed_on !== undefined) this.assertDay(next.completed_on);
    const row = await this.repository.update(scope, userId, id, next);
    if (!row) throw new NotFoundException('Item not found');
    return { item: shapeExternal(row) };
  }

  async remove(scope: OrgScope, userId: number, id: number): Promise<void> {
    if (!(await this.repository.remove(scope, userId, id))) throw new NotFoundException('Item not found');
  }

  /** The admin learner record's "Self-reported" list. */
  async forAdmin(scope: OrgScope, userId: number) {
    const rows = await this.repository.listForAdmin(scope, userId);
    return rows.map((r) => ({ ...shapeExternal(r), self_reported: true as const }));
  }
}
