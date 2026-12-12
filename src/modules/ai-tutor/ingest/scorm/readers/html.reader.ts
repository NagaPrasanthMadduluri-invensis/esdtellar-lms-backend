/**
 * The generic reader (v2 docs/ai-tutor/08 step 5): visible text of each HTML
 * file the manifest lists for a SCO — its launch page first, then the other
 * pages in manifest order. One page = one unit ("Page 4: Scoring"), numbered
 * in that order (quiz pages keep their numbers). Used for hand-built packages,
 * and as the fallback for tools without a reader yet (Captivate, iSpring,
 * Lectora) or whose data could not be parsed.
 *
 * Pages named question*, quiz*, assessment*, test*, exam*, answer* are not
 * read and count as quiz parts; scripts are never read (a `questions.js` is
 * not even opened). Inside a page, forms and quiz markup are dropped
 * (html-visible.ts).
 */
import { visibleText } from '../html-visible';
import { isQuizFileName } from '../scorm-quarantine';
import type { ReaderContext, ReaderOutput, ScormUnit } from '../scorm.types';

const PAGE = /\.(?:html?|xhtml)$/i;

/** The SCO's pages in order: launch file, then listed HTML files. */
export function scoPages(sco: ReaderContext['sco']): string[] {
  const pages = [sco.href, ...sco.files].filter((p): p is string => !!p && !sco.remote && PAGE.test(p));
  return [...new Set(pages)];
}

export async function readHtml(ctx: ReaderContext): Promise<ReaderOutput> {
  const { files, sco, tally } = ctx;
  const units: ScormUnit[] = [];
  let missing = 0;
  for (const [i, page] of scoPages(sco).entries()) {
    if (isQuizFileName(page)) {
      tally.parts++;
      continue;
    }
    if (!files.has(page)) {
      missing++;
      continue;
    }
    const html = await files.text(page);
    if (html === null) continue; // too large / over the package limit: reported by the extractor
    const v = visibleText(html);
    tally.parts += v.quizParts;
    units.push({ scoId: sco.scoId, scoTitle: sco.title, kind: 'page', index: i + 1, title: v.title, blocks: v.blocks });
  }
  const partialReasons = missing
    ? [`${missing} ${missing === 1 ? 'page' : 'pages'} the package lists ${missing === 1 ? 'is' : 'are'} missing from it.`]
    : [];
  return { found: units.length > 0, units, partialReasons };
}
