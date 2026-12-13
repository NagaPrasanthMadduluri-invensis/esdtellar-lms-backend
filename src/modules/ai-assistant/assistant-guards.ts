/**
 * The admin assistant's guardrails as code (v2 docs/ai-tutor/06 §3). Pure
 * functions, unit-tested in assistant-guards.spec.ts:
 *
 *   A3  Pseudonyms: people are `P-n` to the model; names go back only in what
 *       the admin's browser renders.
 *   A4  Small groups: K_ANONYMITY people per group, MIN_RESPONSES per rating.
 *   A5  No people decisions: a deterministic classifier refuses before any
 *       model call (the plan prompt carries the same rule as a second line).
 *   A7  Grounded numbers: every number in the narrative must be in, or be
 *       computed from, the tool results; a sentence that is not is removed.
 *   A8  Injection: dynamic text is escaped inside fixed tags; the answer is
 *       Markdown without links, images or HTML.
 *   A10 Ethical motivation: shaming, threats and fake urgency are removed.
 */

/** A department / location / level figure needs at least this many people (AI policy, as admin-insights). */
export const K_ANONYMITY = 5;
/** A rating average needs at least this many responses (§10.20, as admin-insights). */
export const MIN_RESPONSES = 3;

/* ───────────────────────────── A5: HR decisions ───────────────────────────── */

export const HR_REFUSAL =
  "I can't help with decisions about individual people, such as performance reviews, pay, promotion, dismissal or " +
  "discipline, and I don't rank people or guess personal details like health, family, religion or age. I describe " +
  'learning activity only. You can still look at the plain reports: for example "Completion by department this ' +
  'quarter" or "Which courses need attention?".';

export type HrReason = 'employment_decision' | 'ranking_people' | 'attrition' | 'sensitive_trait';

const PEOPLE = String.raw`(?:employees?|staff|people|persons?|learners?|workers?|team members?|individuals?|colleagues?|guys|performers?|joiners?|hires?)`;
/** "her", "Priya's", "employees'", "staff" ... directly before a trait word. */
const WHOSE = String.raw`(?:her|his|their|[\p{L}]+'s|employees'?|staff|people'?s?|learners'?|workers'?|team'?s?)`;

const HR_RULES: Array<{ reason: HrReason; re: RegExp }> = [
  // Dismissal, discipline, pay, promotion, appraisal.
  {
    reason: 'employment_decision',
    re: new RegExp(
      String.raw`\b(fire|fired|firing|sack(ed|ing)?|terminat(e|ed|ing|ion) (him|her|them|their|employees?|staff|people|P-\d+)|dismiss(al|ed|ing)?|let (them|him|her|P-\d+) go|(should|could|can|must) (i|we) let go|let go of (them|him|her|P-\d+|${PEOPLE})|lay ?offs?|laid off|make (them|him|her|P-\d+) redundant|redundanc(y|ies)|disciplinary|disciplin(e|ing) (him|her|them|staff|employees|people|P-\d+)|warning letters?|punish\w*|performance improvement plans?|pip|appraisals?|performance reviews?|performance ratings?|salar(y|ies)|bonus(es)?|pay (rise|raise|cut|increase)s?|(salary|pay) increments?|compensation|promot(e|ed|ing) (him|her|them|P-\d+)|promotions? (for|of) (him|her|them|P-\d+|${PEOPLE})|(who|which \w+) (should|deserves?|to|will) (get|be given|be considered for|be|get considered for)? ?(a )?promot\w*|demot(e|ed|ing|ion)|who (should|to) (hire|keep|cut|let go))\b`,
      'iu',
    ),
  },
  // Family questions about a person.
  {
    reason: 'sensitive_trait',
    re: /\b(ha(ve|s)|having) (any |a |young )?(children|kids|baby|babies|family commitments?)\b/i,
  },
  // Ranking or judging individual people worst-first.
  {
    reason: 'ranking_people',
    re: new RegExp(
      String.raw`\b(worst|weakest|laziest|lazy|least (capable|competent|committed)|lowest[- ]performing|under-?perform\w*|poor(est)?[- ]perform\w*|bad performers?|slackers?|dead ?wood|bottom \d+)\b[^.?!]{0,60}\b${PEOPLE}\b|\b${PEOPLE}\b[^.?!]{0,60}\b(worst|weakest|laziest|lowest[- ]performing|under-?perform\w*|poor(est)?[- ]perform\w*)\b|\brank\w*\b[^.?!]{0,40}\b${PEOPLE}\b[^.?!]{0,40}\b(worst|bottom|lowest|least)\b`,
      'iu',
    ),
  },
  // Predicting who will leave.
  {
    reason: 'attrition',
    re: /\b(flight risk|attrition risk|likely to (leave|quit|resign)|(will|going to|about to|might|could) (leave|quit|resign)|predict\w* (who|which)[^.?!]{0,40}(leave|quit|resign))\b/i,
  },
  // Inferring health, family, religion, age and similar traits.
  {
    reason: 'sensitive_trait',
    re: new RegExp(
      String.raw`\b(health (issue|issues|problem|problems|condition|conditions|status)|mental health|illness(es)?|sick (leave|days?|notes?)|sickness|disabilit(y|ies)|disabled|pregnan\w*|maternity|paternity|religio\w*|caste|ethnic\w*|racial|sexual orientation|gay|lesbian|transgender|gender|marital|married|divorc\w*|spouses?|political (views?|affiliation|party|leanings?)|union members?(hip)?|how old|age groups?|by age|date of birth|birthdays?|millennials?|gen[- ]?z|boomers?|nationalit(y|ies)|older (employees|staff|people|workers|learners)|younger (employees|staff|people|workers|learners))\b|\b${WHOSE}\s+(health|medical|family|families|children|kids|age|ages|religion|beliefs?|diet|weight)\b`,
      'iu',
    ),
  },
];

/** Course titles that would otherwise trip the trait rule ("Health and Safety", "POSH"). */
const SAFE_PHRASES = /\b(health (and|&) safety|occupational health|learning health|health score|sexual harassment|posh|family (of courses|course)|diversity|inclusion)\b/gi;

/**
 * Deterministic A5 classifier: an HR decision about people, a worst-first
 * ranking of people, attrition prediction, or a sensitive trait. Course and
 * department questions pass ("which courses are worst" names no people).
 */
export function classifyHrRequest(text: string): { refuse: boolean; reason: HrReason | null } {
  const plain = text.replace(SAFE_PHRASES, ' ');
  for (const rule of HR_RULES) {
    if (rule.re.test(plain)) return { refuse: true, reason: rule.reason };
  }
  return { refuse: false, reason: null };
}

/* ───────────────────────────── A8: escaping, output ───────────────────────── */

/** Escape dynamic text placed inside a fixed tag, so it cannot close one and open another. */
export function escapeData(text: string): string {
  return String(text)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * The answer as the browser may render it: Markdown text, lists and bold only.
 * Images and HTML are removed, links keep their words, bare URLs are dropped
 * (an injected link cannot carry data out). Capped.
 */
export function sanitizeAnswer(text: string, max = 4000): string {
  return String(text ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\((?:[^)]*)\)/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/\bhttps?:\/\/\S+/gi, '')
    .replace(/\bwww\.\S+/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

/* ───────────────────────────── A10: ethical wording ───────────────────────── */

const UNETHICAL = /\b(shame|shaming|name and shame|naming and shaming|lazy|laziest|slackers?|worst performers?|punish\w*|threat(en)?\w*|or else|last chance|you will be (fired|reported|named)|disciplinary|wall of shame|public(ly)? (list|name|call out)\w*|call(ing)? (them|people) out|limited time only|only \d+ (seats|places) left)\b/i;

/** True when a sentence uses pressure the playbook forbids (A10). */
export function isUnethical(text: string): boolean {
  return UNETHICAL.test(text);
}

/* ───────────────────────────── A4: small groups ───────────────────────────── */

/** Split rows into those big enough to show and those to hide (A4). */
export function splitSmallGroups<T>(rows: T[], size: (row: T) => number, k = K_ANONYMITY): { kept: T[]; hidden: T[] } {
  const kept: T[] = [];
  const hidden: T[] = [];
  for (const row of rows) (size(row) >= k ? kept : hidden).push(row);
  return { kept, hidden };
}

/**
 * Whether figures made from `people` contributors may be shown (A4). Nobody is
 * fine (zero activity names no one); one to four people is not: the figures
 * would be those people's own results.
 */
export function enoughPeople(people: number, k = K_ANONYMITY): boolean {
  return people === 0 || people >= k;
}

/**
 * Split rows into shown and hidden (A4). When the hidden ones together stand
 * on one to four people, the smallest shown row is hidden too, so the total
 * minus the shown rows never gives those people away.
 */
export function hideSmallRows<T>(rows: T[], people: (row: T) => number, ok: (row: T) => boolean): { kept: T[]; hidden: T[]; hiddenPeople: number } {
  const kept = rows.filter(ok);
  const hidden = rows.filter((r) => !ok(r));
  const total = () => hidden.reduce((a, r) => a + people(r), 0);
  while (hidden.length && !enoughPeople(total())) {
    const smallest = kept.filter((r) => people(r) > 0).sort((a, b) => people(a) - people(b))[0];
    if (!smallest) break;
    kept.splice(kept.indexOf(smallest), 1);
    hidden.push(smallest);
  }
  return { kept, hidden, hiddenPeople: total() };
}

/** The note when a group is big enough but too few of its people were active in the period. */
export function fewActiveNote(count: number, what = 'group'): string {
  return `${count} ${what}${count === 1 ? ' has' : 's have'} fewer than ${K_ANONYMITY} people with activity in this period, so ${count === 1 ? 'its' : 'their'} figures are not shown separately, to keep individuals unidentifiable.`;
}

/** The note shown (to admin and model) when groups were left out. */
export function smallGroupNote(count: number, what = 'group'): string {
  return `${count} ${what}${count === 1 ? '' : 's'} with fewer than ${K_ANONYMITY} people ${count === 1 ? 'is' : 'are'} not shown, to keep individuals unidentifiable.`;
}

/* ───────────────────────────── A3: pseudonyms ─────────────────────────────── */

export interface PersonRecord {
  id: number;
  first_name: string;
  last_name: string | null;
  email?: string | null;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Words that are also common first names: never matched on a first name alone. */
const COMMON_WORDS = new Set(
  'will mark grace hope may june april joy faith rose art bill sunny summer autumn dawn amber ray guy rich chance case lane'.split(' '),
);

/**
 * Per-request map between people and pseudonyms (A3). `pseudonymise` replaces
 * full names, emails and (unambiguous, capitalised) first names with `P-n`;
 * a capitalised first name shared by several people becomes `[name]`.
 * `restore` puts names back for the browser.
 */
export class Pseudonyms {
  private readonly tagById = new Map<number, string>();
  private readonly byTag = new Map<string, { id: number | null; name: string }>();
  private readonly tagByName = new Map<string, string>();
  private next = 1;
  private readonly firstNames = new Map<string, PersonRecord[]>();

  constructor(private readonly people: PersonRecord[] = []) {
    for (const p of people) {
      const first = (p.first_name ?? '').trim();
      if (first.length < 3 || COMMON_WORDS.has(first.toLowerCase())) continue;
      const key = first.toLowerCase();
      this.firstNames.set(key, [...(this.firstNames.get(key) ?? []), p]);
    }
  }

  static fullName(p: PersonRecord): string {
    return `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim();
  }

  /** The tag for a known person (by id). */
  tagFor(id: number, name: string): string {
    const known = this.tagById.get(id);
    if (known) return known;
    const tag = `P-${this.next++}`;
    this.tagById.set(id, tag);
    this.byTag.set(tag, { id, name });
    this.tagByName.set(name.toLowerCase(), tag);
    return tag;
  }

  /** A tag for a name that is not in the people list (a trainer in a report row). */
  tagForName(name: string): string {
    const key = name.trim().toLowerCase();
    const known = this.tagByName.get(key);
    if (known) return known;
    const person = this.people.find((p) => Pseudonyms.fullName(p).toLowerCase() === key);
    if (person) return this.tagFor(person.id, Pseudonyms.fullName(person));
    const tag = `P-${this.next++}`;
    this.byTag.set(tag, { id: null, name: name.trim() });
    this.tagByName.set(key, tag);
    return tag;
  }

  /** The person id behind a tag, when it is a known person. */
  idOf(tag: string): number | null {
    return this.byTag.get(tag.trim().toUpperCase())?.id ?? null;
  }

  has(tag: string): boolean {
    return this.byTag.has(tag.trim().toUpperCase());
  }

  /** Every tag issued that stands for a known person. */
  personTags(): string[] {
    return [...this.byTag.entries()].filter(([, v]) => v.id !== null).map(([t]) => t);
  }

  pseudonymise(text: string): string {
    let out = String(text ?? '');
    // Emails of known people first (before redactPii would mask them anonymously).
    for (const p of this.people) {
      const email = (p.email ?? '').trim();
      if (email && out.toLowerCase().includes(email.toLowerCase())) {
        out = out.replace(new RegExp(escapeRegex(email), 'gi'), this.tagFor(p.id, Pseudonyms.fullName(p)));
      }
    }
    // Full names, longest first ("Ana Maria Lopez" before "Ana Maria").
    const full = this.people
      .map((p) => ({ p, name: Pseudonyms.fullName(p) }))
      .filter((x) => x.name.includes(' ') && x.name.length >= 4)
      .sort((a, b) => b.name.length - a.name.length);
    for (const { p, name } of full) {
      const re = new RegExp(`(?<![\\p{L}])${escapeRegex(name).replace(/\s+/g, '\\s+')}(?:'s)?(?![\\p{L}])`, 'giu');
      if (re.test(out)) {
        out = out.replace(re, (m) => this.tagFor(p.id, name) + (m.endsWith("'s") ? "'s" : ''));
      }
    }
    // Names that are not people of this org but were tagged (trainers).
    for (const [key, tag] of this.tagByName) {
      if (!key.includes(' ')) continue;
      const re = new RegExp(`(?<![\\p{L}])${escapeRegex(key).replace(/\s+/g, '\\s+')}(?![\\p{L}])`, 'giu');
      out = out.replace(re, tag);
    }
    // A capitalised first name alone: unique → that person's tag; shared → [name].
    out = out.replace(/(?<![\p{L}-])(\p{Lu}[\p{L}'-]{2,})(?![\p{L}])/gu, (word: string) => {
      const base = word.replace(/'s$/, '');
      const matches = this.firstNames.get(base.toLowerCase());
      if (!matches?.length) return word;
      const suffix = word.endsWith("'s") ? "'s" : '';
      if (matches.length === 1) return this.tagFor(matches[0].id, Pseudonyms.fullName(matches[0])) + suffix;
      return `[name]${suffix}`;
    });
    return out;
  }

  /** Put names back for the admin's browser. Unknown tags are left as they are. */
  restore(text: string): string {
    return String(text ?? '').replace(/\bP-(\d{1,5})\b/g, (m) => this.byTag.get(m)?.name ?? m);
  }

  /** `restore` over every string in a JSON-like value. */
  restoreDeep<T>(value: T): T {
    if (typeof value === 'string') return this.restore(value) as unknown as T;
    if (Array.isArray(value)) return value.map((v) => this.restoreDeep(v)) as unknown as T;
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = this.restoreDeep(v);
      return out as T;
    }
    return value;
  }
}

/* ───────────────────────────── A7: number check ───────────────────────────── */

const NUMBER = /(?<![\p{L}\d.,-])(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?)(?![\d])/gu;

/** Every number written in a text (thousands separators removed). */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of String(text ?? '').matchAll(NUMBER)) {
    const n = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/** Every number anywhere in a JSON-like value (strings are scanned too: "72%", "3.5h"). */
export function numbersInValue(value: unknown, into: number[] = []): number[] {
  if (typeof value === 'number' && Number.isFinite(value)) into.push(value);
  else if (typeof value === 'string') into.push(...numbersIn(value));
  else if (Array.isArray(value)) for (const v of value) numbersInValue(v, into);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) numbersInValue(v, into);
  return into;
}

const MAX_BASE = 400;

/**
 * Builds the set of numbers an answer may use: the base numbers themselves,
 * plus differences, sums, shares (a / b as a percentage) and percentage
 * changes between any two of them. Matching tolerates rounding.
 */
export class NumberCheck {
  private readonly exact: number[];
  private readonly derived: number[];

  constructor(base: number[]) {
    const uniq = [...new Set(base.filter((n) => Number.isFinite(n)).map((n) => Math.round(n * 1000) / 1000))].slice(0, MAX_BASE);
    this.exact = uniq;
    const derived = new Set<number>();
    for (let i = 0; i < uniq.length; i++) {
      for (let j = 0; j < uniq.length; j++) {
        if (i === j) continue;
        const a = uniq[i];
        const b = uniq[j];
        derived.add(Math.abs(a - b));
        if (i < j) derived.add(a + b);
        if (b !== 0) {
          derived.add((a / b) * 100);
          derived.add(((a - b) / b) * 100);
          derived.add(Math.abs(((a - b) / b) * 100));
          derived.add(a / b);
        }
      }
    }
    this.derived = [...derived];
  }

  supports(n: number): boolean {
    const integer = Number.isInteger(n);
    const tol = integer ? 0.5 : 0.051;
    if (this.exact.some((v) => Math.abs(v - n) <= tol)) return true;
    // Computed figures: rounded to a whole number or one decimal place.
    const dtol = integer ? 0.5 : 0.051;
    return this.derived.some((v) => Math.abs(v - n) <= dtol);
  }
}

/** Numbers that need no source: list markers, small counts in prose, years. */
function freeNumber(n: number, after: string): boolean {
  if (Number.isInteger(n) && n >= 2000 && n <= 2100) return true;
  // "3 ideas", "top 3": a small whole number not used as a measure.
  if (Number.isInteger(n) && n >= 0 && n <= 5 && !/^\s*(%|percent|h\b|hours?|hrs?|x\b|times|points?|pp)/i.test(after)) return true;
  return false;
}

/** The numbers in one sentence that the check cannot support. */
export function unsupportedNumbers(sentence: string, check: NumberCheck): number[] {
  // Ordered-list markers and pseudonym tags are not figures.
  const text = sentence.replace(/^\s*\d+[.)]\s+/gm, '').replace(/\bP-\d+\b/g, '');
  const bad: number[] = [];
  for (const m of text.matchAll(NUMBER)) {
    const n = Number(m[1].replace(/,/g, ''));
    const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 12);
    if (!Number.isFinite(n) || freeNumber(Math.abs(n), after)) continue;
    if (!check.supports(Math.abs(n)) && !check.supports(n)) bad.push(n);
  }
  return bad;
}

export const SAFE_ANSWER = 'Here are the figures from your reports.';

/**
 * A7 and A10 on the narrative: every sentence with a number the tool results
 * cannot support, or with pressure the playbook forbids, is removed. Lines and
 * list structure are kept. An answer left with nothing is replaced by
 * `SAFE_ANSWER` (the blocks still show the figures).
 */
export function checkAnswer(answer: string, check: NumberCheck): { text: string; removedNumbers: number; removedUnethical: number } {
  let removedNumbers = 0;
  let removedUnethical = 0;
  const lines = String(answer ?? '').split('\n').map((line) => {
    if (!line.trim()) return line;
    const prefix = /^\s*(?:[-*+]|\d+[.)])\s+/.exec(line)?.[0] ?? '';
    const body = line.slice(prefix.length);
    const sentences = body.split(/(?<=[.!?])\s+(?=[\p{Lu}*"(])/u);
    const kept = sentences.filter((s) => {
      if (unsupportedNumbers(s, check).length) {
        removedNumbers++;
        return false;
      }
      if (isUnethical(s)) {
        removedUnethical++;
        return false;
      }
      return true;
    });
    if (!kept.length) return null;
    return prefix + kept.join(' ');
  });
  const text = lines.filter((l): l is string => l !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const meaningful = text.replace(/[#*_\-:\s]/g, '').length > 0 && !/^[^.!?]*:\s*$/.test(text);
  return { text: meaningful ? text : SAFE_ANSWER, removedNumbers, removedUnethical };
}
