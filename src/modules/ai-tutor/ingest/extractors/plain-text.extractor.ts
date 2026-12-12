/**
 * Plain .txt / .csv documents. Pure. The whole file is one citation unit
 * (`page_number: 1`) — there are no pages to point at. Paragraphs split on
 * blank lines; a CSV is read as rows in groups of 40 lines. Short heading-like
 * lines feed the answer-key quarantine.
 */
import type { Block, Extraction } from '../ingest.types';
import { QuarantineTracker } from '../quarantine';
import { stripInvisible } from '../text-hygiene';

export function extractPlainText(text: string, opts: { csv?: boolean } = {}): Extraction {
  const clean = stripInvisible(text.replace(/^﻿/, '').replace(/\r\n?/g, '\n'));
  const locator = { page_number: 1, section_heading: null };
  const blocks: Block[] = [];
  if (opts.csv) {
    const lines = clean.split('\n').filter((l) => l.trim());
    for (let i = 0; i < lines.length; i += 40) {
      blocks.push({ text: lines.slice(i, i + 40).join('\n'), kind: 'table', heading: null, locator });
    }
    return { blocks, quarantinedBlocks: 0, partialReasons: [] };
  }
  const tracker = new QuarantineTracker();
  let quarantined = 0;
  for (const para of clean.split(/\n\s*\n/)) {
    const t = para.trim();
    if (!t) continue;
    const first = t.split('\n')[0].trim();
    const headingLike = first.length <= 80 && first.split(/\s+/).length <= 8 && !/[.,;]$/.test(first);
    const dropped = headingLike ? tracker.heading(first, 1) : tracker.active;
    if (dropped) {
      quarantined++;
      continue;
    }
    blocks.push({ text: t, kind: 'paragraph', heading: null, locator });
  }
  return { blocks, quarantinedBlocks: quarantined, partialReasons: [] };
}
