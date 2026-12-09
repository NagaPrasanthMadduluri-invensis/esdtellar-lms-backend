import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

/**
 * Guard (BACKEND_STRUCTURE.md §6.5): server SQL never relies on the database
 * session's time zone. The session runs on the database default (UTC), so a
 * day, week, month, hour or "today" must name India time through
 * `database/india-time.ts`. This scans every non-test source file and fails
 * on the constructs that would silently use the session zone.
 *
 * Prefer the helper. If a construct is really zone-free (a text calendar day
 * formatted for a label, say), add it to ALLOW with the reason.
 */

const SRC = join(__dirname, '..');

/** Calendar-day columns (`date`, or text `YYYY-MM-DD`): `col::date` is zone-free. */
const CALENDAR_DAY_COLUMNS = new Set([
  'due_date', 'date', 'end_date', 'day', 'range_from', 'range_to', 'issue_date',
  'paid_on', 'contract_start', 'contract_end', 'new_due_date', 'due_date_at_request',
  'original_date', 'previous_date',
]);

/** Reviewed exceptions: `file` (relative to src/), a substring of the line, and why. */
const ALLOW: { file: string; contains: string; reason: string }[] = [
  {
    file: 'modules/sessions/sessions.repository.ts',
    contains: "to_char(sd.date::date, 'FMDD Mon')",
    reason: '`session_dates.date` is a text calendar day; formatting it as a label involves no zone.',
  },
];

const EXCLUDED = new Set(['database/india-time.ts', 'database/iso-timestamps.ts']);

interface Finding {
  line: number;
  pattern: string;
  text: string;
}

/** Comments out, line numbers kept. */
export function stripComments(source: string): string {
  const noBlocks = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return noBlocks
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      return line.replace(/\s\/\/.*$/, '').replace(/--.*$/, '');
    })
    .join('\n');
}

const LINE_RULES: { name: string; re: RegExp }[] = [
  { name: 'CURRENT_DATE / LOCALTIMESTAMP / LOCALTIME / CURRENT_TIME', re: /\b(?:CURRENT_DATE|LOCALTIMESTAMP|LOCALTIME|CURRENT_TIME)\b/i },
  { name: 'now()::date', re: /\bnow\(\)\s*::\s*date/i },
  { name: 'date_trunc / to_char / date_part', re: /\b(?:date_trunc|to_char|date_part)\s*\(/i },
  { name: 'EXTRACT (other than EPOCH)', re: /\bEXTRACT\s*\(\s*(?!EPOCH\b)\w+\s+FROM\b/i },
  { name: 'AT TIME ZONE', re: /AT\s+TIME\s+ZONE/i },
  { name: '::timestamp / ::timestamptz', re: /::\s*timestamptz?\b/i },
  { name: '::text of a timestamp', re: /(?:_at|\bat)\s*\)?\s*::\s*text\b|\)\s*::\s*text\s+AS\s+\w*(?:_at|activity)\b/i },
  { name: 'timestamp compared with a ::date', re: /\b\w*_at\s*(?:>=|<=|<|>|=|BETWEEN\b)[^\n]*::\s*date\b/i },
];

/** A `::date` whose left side is neither a bound `${…}` nor a calendar column. */
function badDateCasts(line: string): boolean {
  const re = /::\s*date\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    const left = line.slice(0, m.index).replace(/\s+$/, '');
    if (left.endsWith('}')) continue;
    const token = /([A-Za-z_][\w.]*)$/.exec(left);
    if (!token) return true; // `)::date`, a literal, anything else
    const last = token[1].split('.').pop()!.toLowerCase();
    if (!CALENDAR_DAY_COLUMNS.has(last)) return true;
  }
  return false;
}

export function scanSource(source: string): Finding[] {
  const findings: Finding[] = [];
  stripComments(source)
    .split('\n')
    .forEach((text, i) => {
      for (const rule of LINE_RULES) {
        if (rule.re.test(text)) findings.push({ line: i + 1, pattern: rule.name, text: text.trim() });
      }
      if (badDateCasts(text)) findings.push({ line: i + 1, pattern: '::date of a timestamp', text: text.trim() });
    });
  return findings;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      const rel = relative(SRC, full);
      return rel === 'database/schema' || rel === 'database/migrations' ? [] : sourceFiles(full);
    }
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [full] : [];
  });
}

describe('india-time guard: no SQL relies on the session time zone', () => {
  it('finds no unnamed day / month / "today" construct in src/', () => {
    const problems: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file);
      if (EXCLUDED.has(rel)) continue;
      for (const f of scanSource(readFileSync(file, 'utf8'))) {
        if (ALLOW.some((a) => a.file === rel && f.text.includes(a.contains))) continue;
        problems.push(`${rel}:${f.line}: ${f.pattern}: ${f.text}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('scans a fair number of files (the walk works)', () => {
    expect(sourceFiles(SRC).length).toBeGreaterThan(100);
  });

  describe('the scanner', () => {
    const flags = (s: string) => scanSource(s).length > 0;

    it.each([
      'SELECT c.completed_at::date FROM x',
      'WHERE d = CURRENT_DATE',
      "to_char(x, 'YYYY-MM')",
      'date_trunc(${u}, s.at)',
      'AND ev.earned_at >= ${q}::date',
      'x.created_at::text AS created_at',
      'GREATEST(a, b)::text AS last_activity',
      "(p.created_at AT TIME ZONE 'UTC')::date",
      's.date::timestamptz',
      'EXTRACT(HOUR FROM x)',
      'now()::date',
      'MAX(st.updated_at)::date',
    ])('flags %s', (s) => expect(flags(s)).toBe(true));

    it.each([
      '${from}::date',
      'a.due_date::date - ${indiaTodaySql()}',
      '${indiaDaySql(sql`c.completed_at`)}::text AS day',
      'EXTRACT(EPOCH FROM (now() - beat_at))::int',
      "now() - (${n} || ' days')::interval",
      '-- CURRENT_DATE in a SQL comment',
      '// date_trunc in a line comment',
      ' * to_char in a doc comment',
      'e.day BETWEEN ${from}::date AND ${to}::date',
    ])('passes %s', (s) => expect(flags(s)).toBe(false));
  });
});
