/**
 * The safety net behind the owner's two writing rules (2026-12-02), applied to
 * a model's JSON AFTER it answers, because a prompt is a request, not a
 * guarantee:
 *
 *  1. BOLD IS RARE: at most one `**bold**` phrase per string; any further ones
 *     are unwrapped to plain text (the words stay, the emphasis goes).
 *  2. NO REPEATS: across the whole payload, a list item (a plan action, a
 *     section point, a growth-area action...) whose text repeats one already
 *     seen is dropped. "Seen" compares normalised text: case, punctuation,
 *     bold markers and extra spaces are ignored.
 *
 * Pure functions: no I/O, no model call.
 */

const BOLD = /\*\*([^*]+)\*\*/g;

/** Keep the first `max` bold phrases in a string, unwrap the rest. */
export function limitBold(text: string, max = 1): string {
  let kept = 0;
  return text.replace(BOLD, (whole, inner: string) => {
    kept += 1;
    return kept <= max ? whole : inner;
  });
}

/** The comparison key for "is this the same suggestion". */
export function normalise(text: string): string {
  return text
    .replace(/\*\*/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** A suggestion-like string worth de-duplicating (not a 2-word label). */
function isSuggestion(key: string): boolean {
  return key.split(' ').length >= 4;
}

type Json = unknown;

/**
 * Walk the payload: cap the bold in every string, and drop repeated
 * suggestions from every array (string items, or object items whose
 * suggestion text, `action` / `detail` / `title`, was already seen).
 */
export function tidyAiOutput<T>(payload: T): T {
  const seen = new Set<string>();

  const keyOf = (item: Json): string | null => {
    if (typeof item === 'string') return normalise(item);
    if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const text = [o.action, o.detail, o.reason].find((v) => typeof v === 'string');
      return typeof text === 'string' ? normalise(text) : null;
    }
    return null;
  };

  const walk = (value: Json): Json => {
    if (typeof value === 'string') return limitBold(value);
    if (Array.isArray(value)) {
      const out: Json[] = [];
      for (const item of value) {
        const key = keyOf(item);
        if (key && isSuggestion(key)) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        out.push(walk(item));
      }
      return out;
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, walk(v)]),
      );
    }
    return value;
  };

  return walk(payload) as T;
}
