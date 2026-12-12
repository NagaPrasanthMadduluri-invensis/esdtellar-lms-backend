/**
 * Removes personal identifiers from learner-written text before it leaves the
 * server (v2 docs/ai-tutor/04 §7, guardrail 6). Pure and conservative: a false
 * redaction costs a word, a missed one costs privacy.
 */

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// URLs: keep the host (useful context), drop paths and queries that may carry ids.
const URL = /\bhttps?:\/\/([^\s/?#]+)[^\s]*?(?=[.,;:!?)\]]?(?:\s|$))/gi;
// Phone numbers: 8+ digits with common separators, optional leading +.
const PHONE = /(?<![\w])\+?\d[\d\s().-]{6,}\d(?![\w])/g;
// Any remaining long digit run (ids, cards, account numbers).
const LONG_DIGITS = /\b\d{6,}\b/g;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param names the learner's own first/last name and their manager's names,
 *              read from the database by the caller. Parts shorter than 3
 *              letters are ignored (too many false hits).
 */
export function redactPii(text: string, names: Array<string | null | undefined> = []): string {
  let out = text
    .replace(EMAIL, '[email]')
    .replace(URL, (_m, host: string) => `[link: ${host}]`)
    .replace(PHONE, (m) => (m.replace(/\D/g, '').length >= 8 ? '[phone]' : m))
    .replace(LONG_DIGITS, '[number]');

  const parts = new Set<string>();
  for (const name of names) {
    for (const part of String(name ?? '').split(/\s+/)) {
      const clean = part.trim();
      if (clean.length >= 3) parts.add(clean);
    }
  }
  for (const part of parts) {
    out = out.replace(new RegExp(`(?<![\\p{L}])${escapeRegex(part)}(?![\\p{L}])`, 'giu'), '[name]');
  }
  return out;
}
