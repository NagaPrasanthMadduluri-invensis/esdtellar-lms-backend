import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  calendarTruncSql,
  indiaDayEndSql,
  indiaDayOfMonthSql,
  indiaDaySql,
  indiaDayStartSql,
  indiaDaysWindowSql,
  indiaHourSql,
  indiaMonthSeriesSql,
  indiaMonthSql,
  indiaMonthStartSql,
  indiaTodaySql,
  indiaTruncSql,
  indiaWallClockSql,
  isoInstantSql,
  textDaySql,
  utcDaySql,
} from './india-time';

const dialect = new PgDialect();
const render = (q: SQL) => dialect.sqlToQuery(q);
const text = (q: SQL) => render(q).sql.replace(/\s+/g, ' ').trim();
const col = sql`c.completed_at`;
const IN = `((c.completed_at) AT TIME ZONE 'Asia/Kolkata')`;

describe('india-time SQL helpers', () => {
  it('names India time for a day, month, day of month and hour', () => {
    expect(text(indiaDaySql(col))).toBe(`(${IN})::date`);
    expect(text(indiaMonthSql(col))).toBe(`to_char(${IN}, 'YYYY-MM')`);
    expect(text(indiaDayOfMonthSql(col))).toBe(`EXTRACT(DAY FROM ${IN})::int`);
    expect(text(indiaHourSql(col))).toBe(`EXTRACT(HOUR FROM ${IN})::int`);
  });

  it('today is the India day of now()', () => {
    expect(text(indiaTodaySql())).toBe(`(((now()) AT TIME ZONE 'Asia/Kolkata'))::date`);
  });

  it('truncates on India time with a whitelisted unit, and rejects any other', () => {
    expect(text(indiaTruncSql('week', col))).toBe(`date_trunc('week', ${IN})::date`);
    expect(() => indiaTruncSql("day'); DROP TABLE x; --", col)).toThrow(/not an allowed/);
    expect(() => calendarTruncSql('hour', sql`ed.day`)).toThrow(/not an allowed/);
    expect(text(calendarTruncSql('month', sql`ed.day`))).toBe(`date_trunc('month', (ed.day)::timestamp)::date`);
  });

  it('binds a day string as a parameter', () => {
    const q = render(indiaDayStartSql('2026-12-10'));
    expect(q.sql).toBe(`(($1::date)::timestamp AT TIME ZONE 'Asia/Kolkata')`);
    expect(q.params).toEqual(['2026-12-10']);
    expect(text(indiaDayStartSql(sql`a.due_date`))).toBe(`(((a.due_date)::date)::timestamp AT TIME ZONE 'Asia/Kolkata')`);
  });

  it('writes a day window as a half-open range on the raw column', () => {
    const q = render(indiaDaysWindowSql(col, '2026-12-01', '2026-12-09'));
    expect(q.sql.replace(/\s+/g, ' ')).toBe(
      `((c.completed_at) >= (($1::date)::timestamp AT TIME ZONE 'Asia/Kolkata') AND (c.completed_at) < ((($2::date + 1)::date)::timestamp AT TIME ZONE 'Asia/Kolkata'))`,
    );
    expect(q.params).toEqual(['2026-12-01', '2026-12-09']);
    expect(text(indiaDayEndSql('2026-12-09'))).toContain('$1::date + 1');
  });

  it('builds wall clocks, month starts and the month series', () => {
    expect(text(indiaWallClockSql(sql`x`))).toBe(`((x)::timestamp AT TIME ZONE 'Asia/Kolkata')`);
    const start = render(indiaMonthStartSql(2));
    expect(start.sql).toContain("date_trunc('month', ((now()) AT TIME ZONE 'Asia/Kolkata'))");
    expect(start.params).toEqual([2]);
    expect(text(indiaMonthSeriesSql(6))).toContain('generate_series(');
  });

  it('formats an instant as ISO UTC, a UTC day, and a text day', () => {
    expect(text(isoInstantSql(col))).toBe(
      `to_char((c.completed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    );
    expect(text(utcDaySql(col))).toBe(`((c.completed_at) AT TIME ZONE 'UTC')::date`);
    expect(text(textDaySql(sql`a.due_date`))).toBe(`(NULLIF(a.due_date, ''))::date`);
  });
});
