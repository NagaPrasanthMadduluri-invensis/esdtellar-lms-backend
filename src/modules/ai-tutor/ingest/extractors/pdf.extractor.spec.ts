import { blocksFromPages, extractPdf, linesFromItems, type PdfLine } from './pdf.extractor';
import { loadPdfJs } from './pdfjs-loader';

/**
 * A minimal, valid PDF written by hand (no PDF library is a dependency):
 * Helvetica text lines at given sizes and positions, one content stream per
 * page, with a correct xref table.
 */
type L = { text: string; size: number; y: number; x?: number };
function buildPdf(pages: L[][]): Uint8Array {
  const objs: string[] = [];
  const add = (s: string) => objs.push(s);
  add(''); // 1 catalog
  add(''); // 2 pages
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'); // 3
  const kids: number[] = [];
  for (const lines of pages) {
    const esc = (t: string) => t.replace(/([\\()])/g, '\\$1');
    const content = lines.map((l) => `BT /F1 ${l.size} Tf 1 0 0 1 ${l.x ?? 72} ${l.y} Tm (${esc(l.text)}) Tj ET`).join('\n');
    add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
    const contentId = objs.length;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    kids.push(objs.length);
  }
  objs[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

const line = (text: string, size = 11, y = 700): PdfLine => ({ text, size, y, table: text.includes(' | ') });

describe('pdf lines (pure)', () => {
  it('orders items top-down, left-right, and turns wide gaps into table cells', () => {
    const lines = linesFromItems([
      { str: 'Score', transform: [11, 0, 0, 11, 300, 690], width: 28 },
      { str: 'Name', transform: [11, 0, 0, 11, 72, 690], width: 29 },
      { str: 'Title', transform: [24, 0, 0, 24, 72, 720], width: 50 },
      { str: '  ', transform: [11, 0, 0, 11, 101, 690], width: 199 },
    ]);
    expect(lines.map((l) => l.text)).toEqual(['Title', 'Name | Score']);
    expect(lines[1].table).toBe(true);
    expect(lines[0].size).toBe(24);
  });

  it('largest font becomes section_heading; tables become pipe blocks', () => {
    const body = 'Body text that is long enough to be a real page of content for sure.';
    const out = blocksFromPages([{ pageNumber: 4, hasImages: false, lines: [line('Risk matrix', 20, 740), line(body, 11, 700), line('Name | Score', 11, 680), line('Ann | 9', 11, 666)] }]);
    expect(out.blocks).toEqual([
      { text: body, kind: 'paragraph', heading: 'Risk matrix', locator: { page_number: 4, section_heading: 'Risk matrix' } },
      { text: 'Name | Score\nAnn | 9', kind: 'table', heading: 'Risk matrix', locator: { page_number: 4, section_heading: 'Risk matrix' } },
    ]);
  });

  it('counts scans as needing vision and skips blank pages', () => {
    const out = blocksFromPages([
      { pageNumber: 1, hasImages: true, lines: [line('Fig 1')] },
      { pageNumber: 2, hasImages: false, lines: [] },
    ]);
    expect(out.needsVision).toBe(1);
    expect(out.blocks).toEqual([]);
  });

  it('leaves out answer-key pages until the next heading of the same size', () => {
    const text = 'x'.repeat(60);
    const out = blocksFromPages([
      { pageNumber: 1, hasImages: false, lines: [line('Chapter 1', 20, 740), line(`teach ${text}`)] },
      { pageNumber: 2, hasImages: false, lines: [line('Answer key', 20, 740), line(`1. B ${text}`)] },
      { pageNumber: 3, hasImages: false, lines: [line(`2. C ${text}`), line(`3. A ${text}`, 11, 680)] },
      { pageNumber: 4, hasImages: false, lines: [line('Chapter 2', 20, 740), line(`more ${text}`)] },
    ]);
    expect(out.quarantinedBlocks).toBe(2);
    expect(out.blocks.map((b) => (b.locator as { page_number: number }).page_number)).toEqual([1, 4]);
  });
});

const pdfjsReady = loadPdfJs() !== null;
if (!pdfjsReady) {
  // eslint-disable-next-line no-console
  console.warn('pdfjs-dist is not installed here (set TUTOR_PDFJS_DIR): the real-PDF tests are skipped.');
}
(pdfjsReady ? describe : describe.skip)('pdf extractor with pdf.js', () => {
  it('reads each page with the same page numbers pdf.js shows', async () => {
    const pdf = buildPdf([
      [{ text: 'Safety basics', size: 24, y: 720 }, { text: 'Always wear gloves when handling the chemical drums in bay 4.', size: 11, y: 690 }],
      [{ text: 'Hi', size: 11, y: 700 }],
      [{ text: 'Answer key', size: 24, y: 720 }, { text: 'Question 1: the answer is B, because gloves are required.', size: 11, y: 690 }],
      [{ text: 'Appendix', size: 24, y: 720 }, { text: 'Name', size: 11, y: 690 }, { text: 'Score', size: 11, y: 690, x: 300 }, { text: 'Everything on this page has enough characters to be read.', size: 11, y: 670 }],
    ]);
    const out = await extractPdf(pdf, { maxPages: 300 });
    expect(out.pageCount).toBe(4);
    expect(out.blocks[0]).toEqual(expect.objectContaining({
      heading: 'Safety basics',
      locator: { page_number: 1, section_heading: 'Safety basics' },
    }));
    expect(out.blocks[0].text).toContain('Always wear gloves');
    expect(out.quarantinedBlocks).toBe(1);
    expect(out.blocks.some((b) => b.text.includes('answer is B'))).toBe(false);
    // Page 2 has under 40 characters and no image: blank, not a scan.
    expect(out.needsVision).toBe(0);
    // Page 4's own heading of the same size ends the answer key; its table survives.
    expect(out.blocks.find((b) => b.kind === 'table')).toEqual(expect.objectContaining({
      text: 'Name | Score', locator: { page_number: 4, section_heading: 'Appendix' },
    }));
    expect(out.partialReasons).toEqual([]);
  });

  it('stops at the page limit and says so', async () => {
    const pdf = buildPdf(Array.from({ length: 3 }, (_, i) => [{ text: `Page ${i + 1} has a good amount of readable text on it, more than forty letters.`, size: 11, y: 700 }]));
    const out = await extractPdf(pdf, { maxPages: 2 });
    expect(out.pagesRead).toBe(2);
    expect(out.partialReasons).toEqual(['Only the first 2 of 3 pages are read.']);
    expect(out.blocks.map((b) => (b.locator as { page_number: number }).page_number)).toEqual([1, 2]);
  });

  it('throws on a damaged file', async () => {
    await expect(extractPdf(new Uint8Array(Buffer.from('not a pdf')), { maxPages: 10 })).rejects.toBeTruthy();
  });
});
