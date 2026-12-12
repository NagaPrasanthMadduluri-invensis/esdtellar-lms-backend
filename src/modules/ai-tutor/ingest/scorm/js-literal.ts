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
