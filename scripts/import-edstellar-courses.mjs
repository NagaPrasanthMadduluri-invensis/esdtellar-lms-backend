/**
 * Loads Edstellar's course list (CSV or XLSX) into `edstellar_courses`, the
 * list the Services search and the Skill catalogue read.
 *
 *   node scripts/import-edstellar-courses.mjs courses.xlsx              (dry run)
 *   node scripts/import-edstellar-courses.mjs courses.xlsx --apply      (writes)
 *   ... --apply --deactivate-missing    (hides courses that are not in the file)
 *
 * Columns, in any order and any letter case: name, category, description.
 * A row is rejected (and printed by its row number, header being row 1) when
 * the name or category is empty, the description is over 450 characters, or
 * it repeats an earlier row's name and category. Rows are matched on
 * lower(name) + lower(category): a match is updated, anything else inserted.
 *
 * DRY RUN IS THE DEFAULT and it runs the real statements inside a transaction
 * that is rolled back, so the counts are exact. `--apply` commits. This writes
 * PLATFORM-WIDE data (every tenant sees these courses): only ever --apply the
 * owner's real file, never a test fixture, against a shared database.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import pg from 'pg';
import * as XLSX from 'xlsx';

try {
  for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {
  /* env may be injected rather than filed */
}

const MAX_DESCRIPTION = 450;

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const deactivateMissing = args.includes('--deactivate-missing');
const file = args.find((a) => !a.startsWith('--'));

if (!file) {
  console.error('Usage: node scripts/import-edstellar-courses.mjs <file.csv|file.xlsx> [--apply] [--deactivate-missing]');
  process.exit(1);
}

/** Reads the first sheet into `{ row, name, category, description }` objects. */
function readRows(path) {
  const workbook = XLSX.read(readFileSync(resolve(path)), { type: 'buffer', cellDates: false });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new Error('The file has no sheet');
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
  return raw.map((record, index) => {
    const lowered = Object.fromEntries(
      Object.entries(record).map(([k, v]) => [String(k).trim().toLowerCase(), v]),
    );
    return {
      row: index + 2,
      name: String(lowered.name ?? '').trim(),
      category: String(lowered.category ?? '').trim(),
      description: String(lowered.description ?? '').trim(),
      hasColumns: 'name' in lowered && 'category' in lowered,
    };
  });
}

const rows = readRows(file);
if (rows.length === 0) {
  console.error('No data rows found.');
  process.exit(1);
}
if (!rows[0].hasColumns) {
  console.error('The file needs "name" and "category" columns (and optionally "description").');
  process.exit(1);
}

const accepted = [];
const rejected = [];
for (const r of rows) {
  let reason = null;
  if (!r.name) reason = 'empty name';
  else if (!r.category) reason = 'empty category';
  else if (r.description.length > MAX_DESCRIPTION) {
    reason = `description is ${r.description.length} characters (max ${MAX_DESCRIPTION})`;
  }
  if (reason) {
    rejected.push({ row: r.row, reason });
    continue;
  }
  accepted.push(r);
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  options: '-c TimeZone=UTC',
});

const client = await pool.connect();
let inserted = 0;
let updated = 0;
let deactivated = 0;
let collapsed = 0;
try {
  await client.query('BEGIN');

  if (accepted.length > 0) {
    // Postgres decides what a duplicate is (lower(), not JS toLowerCase), so
    // the first row of each (lower(name), lower(category)) wins, in file order.
    const { rows: distinct } = await client.query(
      `SELECT count(*)::int AS n FROM (
         SELECT DISTINCT lower(n), lower(c) FROM unnest($1::text[], $2::text[]) AS t(n, c)
       ) d`,
      [accepted.map((r) => r.name), accepted.map((r) => r.category)],
    );
    collapsed = accepted.length - distinct[0].n;
    const { rows: result } = await client.query(
      `INSERT INTO edstellar_courses (name, category, description)
       SELECT DISTINCT ON (lower(n), lower(c)) n, c, d
         FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS t(n, c, d, ord)
        ORDER BY lower(n), lower(c), ord
       ON CONFLICT (lower(name), lower(category)) DO UPDATE
         SET name = EXCLUDED.name,
             category = EXCLUDED.category,
             description = EXCLUDED.description,
             is_active = TRUE,
             updated_at = now()
       WHERE edstellar_courses.name IS DISTINCT FROM EXCLUDED.name
          OR edstellar_courses.category IS DISTINCT FROM EXCLUDED.category
          OR edstellar_courses.description IS DISTINCT FROM EXCLUDED.description
          OR NOT edstellar_courses.is_active
       RETURNING (xmax = 0) AS inserted`,
      [accepted.map((r) => r.name), accepted.map((r) => r.category), accepted.map((r) => r.description)],
    );
    inserted = result.filter((r) => r.inserted).length;
    updated = result.length - inserted;
  }

  if (deactivateMissing) {
    if (accepted.length === 0) {
      throw new Error('Refusing --deactivate-missing: the file has no valid rows');
    }
    const { rowCount } = await client.query(
      `UPDATE edstellar_courses c
          SET is_active = FALSE, updated_at = now()
        WHERE c.is_active
          AND NOT EXISTS (
            SELECT 1 FROM unnest($1::text[], $2::text[]) AS k(n, cat)
             WHERE lower(k.n) = lower(c.name) AND lower(k.cat) = lower(c.category)
          )`,
      [accepted.map((r) => r.name), accepted.map((r) => r.category)],
    );
    deactivated = rowCount ?? 0;
  }

  await client.query(apply ? 'COMMIT' : 'ROLLBACK');
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  console.error(`Failed, nothing was written: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}

if (process.exitCode !== 1) {
  console.log(apply ? 'APPLIED' : 'DRY RUN (nothing written, pass --apply to write)');
  console.log(`  rows read:   ${rows.length}`);
  console.log(`  inserted:    ${inserted}`);
  console.log(`  updated:     ${updated}`);
  console.log(`  unchanged:   ${accepted.length - collapsed - inserted - updated}`);
  console.log(`  deactivated: ${deactivated}${deactivateMissing ? '' : ' (not requested)'}`);
  console.log(`  duplicates:  ${collapsed} (same name and category, first row kept)`);
  console.log(`  rejected:    ${rejected.length}`);
  for (const r of rejected) console.log(`    row ${r.row}: ${r.reason}`);
}
