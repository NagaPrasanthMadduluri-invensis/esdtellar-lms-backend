/**
 * iSpring (PowerPoint published to HTML5 by iSpring Suite / Presenter; v2
 * docs/ai-tutor/08 "Per tool"). Pure apart from the budgeted file reads; no
 * package code runs.
 *
 * Checked on iSpring's own published sample (ispringsolutions/Player-SDK,
 * player platform 10): the launch page holds
 * `var presInfo = "<base64 of zlib-deflated JSON>"`. The JSON's `s[]` lists
 * the slides in order: `t` = slide title, `s` = slide file
 * (`data/slideN.js`), `x` = the slide's text as plain lines (`\r\n` / `\r`
 * between text boxes and paragraphs). The slide files themselves hold
 * absolutely positioned spans (animated text split per letter), so `x` is the
 * text to read. One slide = one unit, numbered as the player shows them.
 *
 * The string is cut out by the literal scanner, base64-decoded and inflated
 * with an output cap; nothing is evaluated. Quiz: iSpring QuizMaker quizzes
 * and their slide data were not in the sample (unverified); a slide holding
 * an answer key, or titled only as a quiz, is dropped. Speaker notes were not
 * in the sample either.
 */
import { inflateRawSync, inflateSync } from 'node:zlib';

import { tidy } from '../../extractors/html-text';
import { stripInvisible } from '../../text-hygiene';
import type { VisibleBlock } from '../html-visible';
import { parseJson, scanStringLiteral } from '../js-literal';
import { holdsAnswerKey, isQuizOnlyTitle } from '../scorm-quarantine';
import type { ReaderContext, ReaderOutput, ScormUnit } from '../scorm.types';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The presentation info of a launch page, or null. */
export function presInfo(html: string, maxBytes: number): Obj | null {
  const m = /\bpresInfo\s*=\s*/.exec(html);
  if (!m) return null;
  const lit = scanStringLiteral(html, m.index + m[0].length);
  if (!lit || !/^[A-Za-z0-9+/=\s]+$/.test(lit.value)) return null;
  const raw = Buffer.from(lit.value.replace(/\s+/g, ''), 'base64');
  for (const inflate of [inflateSync, inflateRawSync]) {
    try {
      const v = parseJson(inflate(raw, { maxOutputLength: maxBytes }).toString('utf8'));
      if (isObj(v)) return v;
    } catch {
      // not this encoding, or over the cap
    }
  }
  const plain = parseJson(raw.toString('utf8'));
  return isObj(plain) ? plain : null;
}

export async function readIspring(ctx: ReaderContext): Promise<ReaderOutput> {
  const { files, sco, tally } = ctx;
  const candidates = [sco.href, ...files.files.filter((f) => /(^|\/)index\.html?$/i.test(f))]
    .filter((p): p is string => !!p && files.has(p));
  let info: Obj | null = null;
  for (const page of [...new Set(candidates)]) {
    const html = await files.text(page, 'data');
    info = html ? presInfo(html, files.limits.maxDataBytes) : null;
    if (info) break;
  }
  const slides = info && Array.isArray(info.s) ? (info.s as unknown[]).filter(isObj) : [];
  if (!slides.length) return { found: false, units: [], partialReasons: [] };

  const units: ScormUnit[] = [];
  slides.forEach((s, i) => {
    const title = str(s.t);
    if (holdsAnswerKey(s)) {
      tally.questions++;
      return;
    }
    if (isQuizOnlyTitle(title)) {
      tally.parts++;
      return;
    }
    const lines = (typeof s.x === 'string' ? s.x : '')
      .split(/\r\n|\r|\n/)
      .map((l) => tidy(stripInvisible(l)))
      .filter(Boolean);
    const blocks: VisibleBlock[] = lines.length ? [{ text: lines.join('\n'), kind: 'paragraph' }] : [];
    units.push({ scoId: sco.scoId, scoTitle: sco.title, kind: 'slide', index: i + 1, title, toolRef: str(s.s), blocks });
  });
  return { found: true, units, partialReasons: [] };
}
