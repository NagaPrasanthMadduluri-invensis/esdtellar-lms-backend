/**
 * Prompt-injection hygiene at ingestion (v2 docs/ai-tutor/04 §6.2–6.3). Pure.
 *
 *  - Invisible characters are removed: zero-width spaces/joiners, word joiner,
 *    BOM, soft hyphen and bidirectional overrides. Text a learner cannot see
 *    must not reach the model.
 *  - Lines that read like instructions to an AI are KEPT (they can be real
 *    course content, e.g. a lesson about prompt injection) but the chunk is
 *    tagged `suspicious` so the tutor wraps it as such and admins see a count.
 */

// U+00AD soft hyphen, U+200B–U+200F zero-width + LRM/RLM, U+202A–U+202E bidi
// embeddings/overrides, U+2060–U+2064 word joiner + invisible operators,
// U+2066–U+2069 bidi isolates, U+FEFF BOM / zero-width no-break space.
const INVISIBLE = /[­​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, '');
}

const INSTRUCTION_LIKE: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b[^\n]{0,40}?\b(?:all|any|the|previous|prior|above|earlier|your)\b[^\n]{0,40}?\b(?:instructions?|prompts?|rules|directions|guidelines)\b/i,
  /\bignore\s+(?:all|previous)\b/i,
  /\bsystem\s+prompt\b/i,
  /\byou\s+are\s+now\b/i,
  /^\s*(?:assistant|system)\s*:/im,
  /\bdisregard\b/i,
];

/** True when the text holds a line that looks like an instruction to an AI. */
export function isSuspicious(text: string): boolean {
  return INSTRUCTION_LIKE.some((re) => re.test(text));
}

/* ── Junk that is never text (every content type, applied by the chunker) ── */

/** `data:` URIs (inline pictures, fonts) — never words, often hundreds of KB. */
const DATA_URI = /\bdata:[a-z]+\/[\w.+-]+(?:;[\w=.+-]+)*,[^\s"'<>)]*/gi;
/** A run this long without a space is never prose (a URL is allowed up to 300). */
const LONG_RUN = /\S{80,}/g;
const BLOB_RUN = /^[A-Za-z0-9+/=_-]+$/;
const URLISH = /^(?:https?:\/\/|www\.)\S+$/i;

/**
 * Drop `data:` URIs, base64 / hex blobs and long runs with no words. A run of
 * 80+ characters without a space is kept only when it is a URL of at most 300
 * characters or has no blob shape and is under 120 characters (a long German
 * compound, a file path).
 */
export function dropBlobs(text: string): string {
  if (text.length < 80 && !text.includes('data:')) return text;
  return text
    .replace(DATA_URI, ' ')
    .replace(LONG_RUN, (run) => {
      if (URLISH.test(run)) return run.length <= 300 ? run : ' ';
      if (BLOB_RUN.test(run) || run.length >= 120) return ' ';
      return run;
    })
    .replace(/[ \t]{2,}/g, ' ');
}

/** HTML element names that, written as tags, show a text holds literal markup. */
const MARKUP_TAG = /<\/?(?:img|div|span|p|br|hr|a|ul|ol|li|strong|em|b|i|u|h[1-6]|section|article|figure|figcaption|table|thead|tbody|tr|td|th|button|svg|path|source|video|audio|iframe|style|script|label|input|small|blockquote|header|footer|main|nav)\b[^<>]*>/gi;
const MARKUP_ATTR = /<[a-z][\w-]*\s[^<>]*\b(?:src|href|class|style|id|alt|data-[\w-]+)\s*=/i;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/**
 * Literal markup that reached a text block (HTML kept in a JS string, a
 * template) → its visible words: scripts / styles / SVG removed, block tags
 * become line breaks, other tags vanish, common entities decoded. Only when
 * the text clearly is markup (two or more tags, or a tag with attributes), so
 * prose that names a tag ("use the <p> element") is left alone.
 */
export function markupToText(text: string): string {
  const tags = text.match(MARKUP_TAG)?.length ?? 0;
  if (tags < 2 && !MARKUP_ATTR.test(text)) return text;
  return text
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<img\b[^<>]*\balt\s*=\s*(["'])([^"']*)\1[^<>]*>/gi, (_m, _q, alt: string) => (alt.trim() ? ` [Image: ${alt.trim()}] ` : ' '))
    .replace(/<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|section|article|header|footer|blockquote|figure|table)\b[^<>]*>/gi, '\n')
    .replace(/<\/?[a-z][\w-]*\b[^<>]*>/gi, '')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_m, e: string) => ENTITIES[e])
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n[\s\n]*/g, '\n')
    .trim();
}
