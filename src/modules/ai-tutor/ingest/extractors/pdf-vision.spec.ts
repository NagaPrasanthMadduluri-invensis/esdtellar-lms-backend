import { buildPdf, jpeg } from '../../../../../test/fixtures/media-files';
import type { MediaReader, PictureOutcome, PictureRequest } from '../vision/vision.types';
import { CHART_IMAGE_SHARE, extractPdf, pageShapes } from './pdf.extractor';
import { loadPdfJs } from './pdfjs-loader';

const pdfjs = loadPdfJs();
const pic = jpeg(400, 500);
const body = (y: number, page: number) => ({ text: `Page ${page} explains the escalation policy in plain words for every new starter on the team.`, size: 11, y });

/** A fake picture reader: answers by page number (the request id). */
function fakeReader(answer: (id: string, bytes: Buffer) => PictureOutcome, on = true) {
  const seen: PictureRequest[] = [];
  const reader: MediaReader = {
    picturesOn: on,
    pictures: async (items) => {
      seen.push(...items);
      return new Map(items.map((i) => [i.id, answer(i.id, i.bytes)]));
    },
    narration: async () => new Map(),
  };
  return { reader, seen };
}

describe('pageShapes (pure)', () => {
  const OPS = { save: 1, restore: 2, transform: 3, paintImageXObject: 4, fill: 5, stroke: 6 };
  it('follows the transform stack to the drawn size of a picture, and counts painted paths', () => {
    const s = pageShapes({
      fnArray: [1, 3, 4, 2, 5, 6, 6],
      argsArray: [null, [306, 0, 0, 396, 0, 0], ['img'], null, null, null, null],
    }, OPS, [0, 0, 612, 792]);
    expect(s.hasImages).toBe(true);
    expect(s.imageShare).toBeCloseTo(0.25, 2);
    expect(s.paths).toBe(3);
    expect(pageShapes({ fnArray: [], argsArray: [] }, OPS, [0, 0, 612, 792])).toEqual({ hasImages: false, imageShare: 0, paths: 0 });
    expect(CHART_IMAGE_SHARE).toBe(0.25);
  });
});

(pdfjs && pic ? describe : describe.skip)('scanned and chart-heavy PDFs (pdf.js + @napi-rs/canvas)', () => {
  const scanPage = { pictures: [{ jpeg: pic!, w: 400, h: 500, x: 0, y: 0, dw: 612, dh: 792 }] };
  const chartPage = { lines: [body(740, 2)], pictures: [{ jpeg: pic!, w: 400, h: 500, x: 72, y: 200, dw: 400, dh: 400 }] };
  const textPage = [body(740, 3)];
  const pdf = buildPdf([scanPage, chartPage, textPage]);

  it('a scan page is drawn and read; a big chart on a text page gets its description added; plain text pages are not sent', async () => {
    const { reader, seen } = fakeReader((id) => ({
      ok: true,
      note: id === '1'
        ? { kind: 'scan', text: 'Refund policy\nRefunds within 30 days.', visual: '' }
        : { kind: 'chart', text: 'Q1 42%\nQ2 58%', visual: 'A bar chart of refunds by quarter.' },
    }));
    const onPlan = jest.fn();
    const x = await extractPdf(pdf, { maxPages: 10, vision: { maxPages: 10, reader, onPlan } });
    expect(seen.map((s) => s.id)).toEqual(['1', '2']); // scans first
    expect(onPlan).toHaveBeenCalledWith(2);
    // Drawn pages are real JPEGs.
    expect(seen[0].bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    const byPage = (n: number) => x.blocks.filter((b) => (b.locator as { page_number: number }).page_number === n).map((b) => b.text).join('\n');
    expect(byPage(1)).toContain('Refunds within 30 days.');
    expect(byPage(2)).toContain('Page 2 explains');
    expect(byPage(2)).toContain('A bar chart of refunds by quarter.');
    expect(byPage(3)).toContain('Page 3 explains');
    expect(x.partialReasons).toEqual([]);
    expect(x.notes).toEqual(['2 pages were read from their pictures by the AI picture reader (scans, charts or tables).']);
    expect(x.facts).toEqual(expect.objectContaining({ vision: 2, unread: 0, retry: null, pending: false }));
  });

  it('switched off: no drawing, the scan stays unread with the reason; a page cap leaves the rest "limit"', async () => {
    const off = fakeReader(() => ({ ok: false, why: 'failed' }), false);
    const x = await extractPdf(pdf, { maxPages: 10, vision: { maxPages: 10, reader: off.reader } });
    expect(off.seen).toEqual([]);
    expect(x.partialReasons[0]).toMatch(/^1 page looks like a scan or a picture and wasn't read: /);
    expect(x.facts).toEqual(expect.objectContaining({ vision: 0, unread: 1, unreadWhy: 'off', retry: 'off' }));

    const capped = fakeReader(() => ({ ok: true, note: { kind: 'scan', text: 'Scanned words here.', visual: '' } }));
    const y = await extractPdf(pdf, { maxPages: 10, vision: { maxPages: 1, reader: capped.reader } });
    expect(capped.seen.map((s) => s.id)).toEqual(['1']);
    expect(y.facts).toEqual(expect.objectContaining({ vision: 1, unread: 1, unreadWhy: 'limit' }));
    expect((y.notes ?? []).some((n) => /^1 chart or table on text pages wasn't described/.test(n))).toBe(true);
  });

  it('an answer-key picture is left out; a budget stop is retried; no vision keeps the old wording', async () => {
    const key = fakeReader((id) => (id === '1'
      ? { ok: false, why: 'budget' }
      : { ok: true, note: { kind: 'chart', text: 'Answer key\nQ1: B', visual: '' } }));
    const x = await extractPdf(pdf, { maxPages: 10, vision: { maxPages: 10, reader: key.reader } });
    expect(x.blocks.map((b) => b.text).join('\n')).not.toContain('Q1: B');
    expect(x.quarantinedBlocks).toBeGreaterThanOrEqual(1);
    expect(x.facts).toEqual(expect.objectContaining({ unreadWhy: 'budget', retry: 'budget' }));

    const plain = await extractPdf(pdf, { maxPages: 10 });
    expect(plain.partialReasons).toEqual(["1 page looks like a scan or a picture; the tutor can't read those yet."]);
    expect(plain.facts).toBeUndefined();
  });
});
