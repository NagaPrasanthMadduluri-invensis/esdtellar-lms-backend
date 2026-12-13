/**
 * Pull data out of authoring-tool JavaScript WITHOUT running it (v2
 * docs/ai-tutor/08: "no package code runs"). Pure.
 *
 * Storyline, Rise and H5P publish their course as a string or object literal
 * handed to a function call — `globalProvideData('slide', '…')`,
 * `__jsonp('id', '…')`, `deserialize("…")`, `H5PIntegration = {…}`. This file
 * finds the call by name and scans its arguments with a strict literal
 * scanner: only quoted strings (escape sequences decoded by the JS rules) and
 * brace-balanced object text are accepted. Anything else — a variable, an
 * expression, a template with `${…}` — is refused, never evaluated. The caller
 * then `JSON.parse`s (or base64-decodes) what came back.
 */

export interface StringLiteral {
  value: string;
  /** Index just past the closing quote. */
  end: number;
}

const SIMPLE_ESCAPES: Record<string, string> = {
  n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0',
};

/** Scan a JS string literal starting at `src[start]` (a quote). Null when it is not one. */
export function scanStringLiteral(src: string, start: number): StringLiteral | null {
  const quote = src[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  let out = '';
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === quote) return { value: out, end: i + 1 };
    if (quote === '`' && ch === '$' && src[i + 1] === '{') return null; // an expression: refused
    if ((ch === '\n' || ch === '\r') && quote !== '`') return null;
    if (ch !== '\\') {
      out += ch;
      i++;
      continue;
    }
    const e = src[i + 1];
    if (e === undefined) return null;
    if (e in SIMPLE_ESCAPES && !(e === '0' && /[0-9]/.test(src[i + 2] ?? ''))) {
      out += SIMPLE_ESCAPES[e];
      i += 2;
    } else if (e === 'x') {
      const hex = src.slice(i + 2, i + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 4;
    } else if (e === 'u') {
      if (src[i + 2] === '{') {
        const close = src.indexOf('}', i + 3);
        const hex = close < 0 ? '' : src.slice(i + 3, close);
        if (!/^[0-9a-fA-F]{1,6}$/.test(hex) || parseInt(hex, 16) > 0x10ffff) return null;
        out += String.fromCodePoint(parseInt(hex, 16));
        i = close + 1;
      } else {
        const hex = src.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
      }
    } else if (e === '\r') {
      i += src[i + 2] === '\n' ? 3 : 2; // line continuation
    } else if (e === '\n' || e === ' ' || e === ' ') {
      i += 2;
    } else {
      out += e; // \' \" \\ \/ and identity escapes
      i += 2;
    }
  }
  return null;
}

/** Skip whitespace and comments from `i`; returns the next significant index. */
function skipSpace(src: string, i: number): number {
  for (;;) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src.startsWith('//', i)) {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl + 1;
    } else if (src.startsWith('/*', i)) {
      const close = src.indexOf('*/', i + 2);
      i = close < 0 ? src.length : close + 2;
    } else return i;
  }
}

/** One call's arguments: the string value, or null for an argument that is not a plain string literal. */
export type CallArgs = Array<string | null>;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Every call of `name(…)` in `src` (also `window.name(…)`, `x && name(…)`),
 * with its arguments. Arguments that are not string literals come back as
 * null and are never evaluated; scanning stops at the first one that is not
 * followed by `,` or `)`.
 */
export function findCalls(src: string, name: string): CallArgs[] {
  const out: CallArgs[] = [];
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(name)}\\s*\\(`, 'g');
  for (const m of src.matchAll(re)) {
    const args: CallArgs = [];
    let i = skipSpace(src, m.index + m[0].length);
    while (i < src.length && src[i] !== ')') {
      const lit = scanStringLiteral(src, i);
      if (lit) {
        args.push(lit.value);
        i = skipSpace(src, lit.end);
      } else {
        args.push(null);
        // Skip a non-literal argument only if it is a bare identifier or number.
        const word = /^[A-Za-z0-9_$.]+/.exec(src.slice(i, i + 200));
        if (!word) break;
        i = skipSpace(src, i + word[0].length);
      }
      if (src[i] === ',') i = skipSpace(src, i + 1);
      else if (src[i] !== ')') break;
    }
    if (args.length) out.push(args);
  }
  return out;
}

/**
 * The brace-balanced object literal that follows `marker` (e.g.
 * `H5PIntegration =`), as source text without comments, or null. Strings are
 * skipped by the scanner, so a `}` in a string does not end it.
 */
export function objectLiteralAfter(src: string, marker: RegExp): string | null {
  const m = marker.exec(src);
  if (!m) return null;
  let i = skipSpace(src, m.index + m[0].length);
  if (src[i] !== '{') return null;
  // Copy the literal without its comments (JSON has none).
  let out = '';
  let depth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const lit = scanStringLiteral(src, i);
      if (!lit) return null;
      out += src.slice(i, lit.end);
      i = lit.end;
      continue;
    }
    if (src.startsWith('//', i) || src.startsWith('/*', i)) {
      i = skipSpace(src, i);
      out += ' ';
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    out += ch;
    i++;
    if (depth === 0) return out;
  }
  return null;
}

/** JSON.parse that returns null instead of throwing. */
export function parseJson(text: string | null | undefined): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;

/**
 * A data string as tools ship it: JSON text, base64 of JSON, or base64 of a
 * URI-encoded JSON. Returns the parsed value or null.
 */
export function decodeDataString(s: string): unknown {
  const t = s.trim();
  if (t.startsWith('{') || t.startsWith('[')) return parseJson(t);
  const compact = t.replace(/\s+/g, '');
  if (compact.length < 8 || !BASE64.test(compact)) return null;
  const text = Buffer.from(compact.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  const direct = parseJson(text);
  if (direct !== null) return direct;
  try {
    return parseJson(decodeURIComponent(text));
  } catch {
    return null;
  }
}

/* ── Object / array literals (script-data courses) ─────────────────────────
 * Custom and AI-generated courses keep their content as plain data in their
 * own scripts: `window.COURSE = {…}`, `const BRANCHES = {…}`, `export default
 * [...]`. `parseJsLiteral` reads such a literal by the JS grammar for literals
 * only — objects (quoted, bare or numeric keys), arrays, strings (and
 * `"a" + "b"` concatenations of strings), templates without `${…}`, numbers,
 * true / false / null / undefined. Anything else (a function, a variable, a
 * call, a computed key, a spread) is SKIPPED as balanced source text and
 * becomes `undefined` (dropped): never evaluated. Pure.
 */

/** A value that was not a literal and was skipped. */
const SKIPPED = Symbol('skipped');
const MAX_LITERAL_DEPTH = 120;
const IDENT = /^[A-Za-z_$][\w$]*/;
const NUMBER = /^-?(?:0[xX][0-9a-fA-F]+|(?:\d[\d_]*\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/;

/** Skip a template literal (with `${…}` parts) from its opening backtick; index after it, or -1. */
function skipTemplate(src: string, i: number): number {
  i++;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') i += 2;
    else if (ch === '`') return i + 1;
    else if (ch === '$' && src[i + 1] === '{') {
      i = skipBalanced(src, i + 2, '}');
      if (i < 0) return -1;
      i++;
    } else i++;
  }
  return -1;
}

/**
 * Skip source text until `stop` (or, with no `stop`, until a `,` `}` `]` `)`
 * at depth 0), stepping over strings, templates, comments and brackets.
 * Returns the index OF the stop character, or -1.
 */
function skipBalanced(src: string, i: number, stop?: string): number {
  let depth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const lit = scanStringLiteral(src, i);
      if (!lit) return -1;
      i = lit.end;
      continue;
    }
    if (ch === '`') {
      i = skipTemplate(src, i);
      if (i < 0) return -1;
      continue;
    }
    if (src.startsWith('//', i) || src.startsWith('/*', i)) {
      i = skipSpace(src, i);
      continue;
    }
    if (depth === 0 && (stop ? ch === stop : ch === ',' || ch === '}' || ch === ']' || ch === ')')) return i;
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth--;
      if (depth < 0) return -1;
    }
    i++;
  }
  return -1;
}

interface Parsed {
  value: unknown;
  end: number;
}

function parseValue(src: string, i: number, depth: number): Parsed | null {
  if (depth > MAX_LITERAL_DEPTH) return null;
  i = skipSpace(src, i);
  const ch = src[i];
  let out: Parsed | null = null;
  if (ch === '{') out = parseObject(src, i, depth);
  else if (ch === '[') out = parseArray(src, i, depth);
  else if (ch === '"' || ch === "'" || ch === '`') {
    const lit = scanStringLiteral(src, i);
    if (lit) {
      // "a" + "b" + 'c': only strings may be joined.
      let value = lit.value;
      let end = lit.end;
      for (;;) {
        const j = skipSpace(src, end);
        if (src[j] !== '+') break;
        const k = skipSpace(src, j + 1);
        const next = scanStringLiteral(src, k);
        if (!next) {
          end = -1;
          break;
        }
        value += next.value;
        end = next.end;
      }
      if (end >= 0) out = { value, end };
    }
  } else {
    const rest = src.slice(i, i + 40);
    const num = NUMBER.exec(rest);
    const word = IDENT.exec(rest);
    if (num && !(word && word[0].length > num[0].length)) out = { value: Number(num[0].replace(/_/g, '')), end: i + num[0].length };
    else if (word && ['true', 'false', 'null', 'undefined'].includes(word[0])) {
      out = { value: word[0] === 'true' ? true : word[0] === 'false' ? false : null, end: i + word[0].length };
    }
  }
  if (out) {
    // A literal followed by an operator (`"a" + x`, `1 * y`, `x ? …`) is an expression.
    const j = skipSpace(src, out.end);
    const next = src[j];
    if (j >= src.length || next === ',' || next === '}' || next === ']' || next === ')' || next === ';') return out;
  }
  const end = skipBalanced(src, i);
  return end < 0 ? null : { value: SKIPPED, end };
}

function parseObject(src: string, i: number, depth: number): Parsed | null {
  const obj: Record<string, unknown> = {};
  i = skipSpace(src, i + 1);
  while (i < src.length && src[i] !== '}') {
    let key: string | null = null;
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const lit = scanStringLiteral(src, i);
      if (!lit) return null;
      key = lit.value;
      i = lit.end;
    } else {
      const m = IDENT.exec(src.slice(i, i + 200)) ?? /^\d+(?:\.\d+)?/.exec(src.slice(i, i + 40));
      if (m) {
        key = m[0];
        i += m[0].length;
      }
    }
    i = skipSpace(src, i);
    if (key !== null && src[i] === ':') {
      const v = parseValue(src, i + 1, depth + 1);
      if (!v) return null;
      if (v.value !== SKIPPED && key !== '__proto__') obj[key] = v.value;
      i = skipSpace(src, v.end);
    } else {
      // Shorthand, method, getter, spread or computed key: skipped, never run.
      const end = skipBalanced(src, i);
      if (end < 0) return null;
      i = end;
    }
    if (src[i] === ',') i = skipSpace(src, i + 1);
    else if (src[i] !== '}') return null;
  }
  return i < src.length ? { value: obj, end: i + 1 } : null;
}

function parseArray(src: string, i: number, depth: number): Parsed | null {
  const arr: unknown[] = [];
  i = skipSpace(src, i + 1);
  while (i < src.length && src[i] !== ']') {
    if (src[i] === ',') {
      i = skipSpace(src, i + 1); // a hole
      continue;
    }
    const v = parseValue(src, i, depth + 1);
    if (!v) return null;
    if (v.value !== SKIPPED) arr.push(v.value);
    i = skipSpace(src, v.end);
    if (src[i] === ',') i = skipSpace(src, i + 1);
    else if (src[i] !== ']') return null;
  }
  return i < src.length ? { value: arr, end: i + 1 } : null;
}

/**
 * The object or array literal starting at `src[start]` (`{` or `[`), with
 * non-literal parts dropped, or null when it is not one (unbalanced, cut off).
 */
export function parseJsLiteral(src: string, start = 0): { value: unknown; end: number } | null {
  const i = skipSpace(src, start);
  if (src[i] !== '{' && src[i] !== '[') return null;
  // The statement may end without `;` (ASI): nothing after the literal is looked at.
  return src[i] === '{' ? parseObject(src, i, 1) : parseArray(src, i, 1);
}

/** One `NAME = {…}` / `[…]` in a script. */
export interface DataAssignment {
  /** `COURSE` for `window.COURSE = …`, `default` for `export default …`, `App.data` for a property. */
  name: string;
  value: unknown;
}

const ASSIGNMENT = new RegExp([
  String.raw`\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=(?!=)`,
  String.raw`\b(?:window|self|globalThis)\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([\w$]+)["']\s*\])\s*=(?!=)`,
  String.raw`\bexport\s+(default)\b`,
  String.raw`\bmodule\s*\.\s*(exports)\s*=(?!=)`,
  String.raw`(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\s*=(?![=>])`,
].join('|'), 'g');
const JSON_PARSE = /^JSON\s*\.\s*parse\s*\(/;

/**
 * Every top-level-looking assignment of an object / array literal (or of
 * `JSON.parse('…')` of a string literal) in a script, in source order. Nested
 * matches inside an already-read literal are not repeated. Never runs code.
 */
export function dataAssignments(src: string, max = 200): DataAssignment[] {
  const out: DataAssignment[] = [];
  let after = 0;
  for (const m of src.matchAll(ASSIGNMENT)) {
    if (out.length >= max) break;
    if (m.index < after) continue;
    const name = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6];
    const i = skipSpace(src, m.index + m[0].length);
    if (src[i] === '{' || src[i] === '[') {
      const lit = parseJsLiteral(src, i);
      if (!lit) continue;
      out.push({ name, value: lit.value });
      after = lit.end;
    } else if (JSON_PARSE.test(src.slice(i, i + 30))) {
      const open = src.indexOf('(', i);
      const lit = scanStringLiteral(src, skipSpace(src, open + 1));
      const value = lit ? parseJson(lit.value) : null;
      if (value && typeof value === 'object') {
        out.push({ name, value });
        after = lit!.end;
      }
    }
  }
  return out;
}
