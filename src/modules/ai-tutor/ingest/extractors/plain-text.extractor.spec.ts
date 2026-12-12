import { extractPlainText } from './plain-text.extractor';

describe('plain text extractor', () => {
  it('splits paragraphs on blank lines, all on page 1', () => {
    const out = extractPlainText('First para\nline two.\r\n\r\nSecond para.');
    expect(out.blocks.map((b) => b.text)).toEqual(['First para\nline two.', 'Second para.']);
    expect(out.blocks[0].locator).toEqual({ page_number: 1, section_heading: null });
  });

  it('leaves out an answer-key section', () => {
    const out = extractPlainText('Intro text here, long enough.\n\nAnswer key\n1. B\n\n2. C is right.\n\nAppendix\nMore.');
    expect(out.blocks.map((b) => b.text)).toEqual(['Intro text here, long enough.', 'Appendix\nMore.']);
    expect(out.quarantinedBlocks).toBe(2);
  });

  it('reads a CSV as table rows in groups of 40', () => {
    const csv = Array.from({ length: 85 }, (_, i) => `a${i},b${i}`).join('\n');
    const out = extractPlainText(csv, { csv: true });
    expect(out.blocks).toHaveLength(3);
    expect(out.blocks[0].kind).toBe('table');
  });
});
