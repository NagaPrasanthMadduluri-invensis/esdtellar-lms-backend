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
