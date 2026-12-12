import { headingAnchors, sanitizeLessonHtml } from '@/common/lesson-html';

import { extractArticle } from './article.extractor';

describe('article extractor', () => {
  it('splits on H1–H3 with the anchors the page is served with', () => {
    const html = sanitizeLessonHtml(
      '<h2>Core concepts</h2><p>Alpha &amp; beta.</p><h3>Next steps</h3><p>Gamma</p><h4>Minor</h4><p>Delta</p>',
    );
    const served = headingAnchors(html).headings.map((h) => h.id);
    const { blocks } = extractArticle(html);
    const anchors = [...new Set(blocks.map((b) => b.locator.heading_anchor_id))];
    expect(anchors).toEqual(served);
    expect(blocks[0]).toEqual({
      text: 'Alpha & beta.', kind: 'paragraph', heading: 'Core concepts',
      locator: { heading_anchor_id: 'sec-1-core-concepts', section_title: 'Core concepts' },
    });
    // H4 stays inside its H3 section.
    expect(blocks.filter((b) => b.locator.heading_anchor_id === 'sec-2-next-steps').map((b) => b.text)).toEqual(['Gamma', 'Minor', 'Delta']);
  });

  it('keeps code, lists and tables intact as Markdown-ish text', () => {
    const html = sanitizeLessonHtml(
      '<h1>T</h1><pre><code>const a = 1;\nif (a &lt; 2) go();</code></pre>' +
        '<ul><li>One</li><li>Two<ol><li>Sub</li></ol></li></ul>' +
        '<table><thead><tr><th>Name</th><th>Score</th></tr></thead><tbody><tr><td>Ann</td><td>9</td></tr></tbody></table>' +
        '<p>Use <code>npm ci</code> first.<br>Then run.</p>',
    );
    const { blocks } = extractArticle(html);
    expect(blocks.map((b) => b.kind)).toEqual(['code', 'list', 'table', 'paragraph']);
    expect(blocks[0].text).toBe('```\nconst a = 1;\nif (a < 2) go();\n```');
    expect(blocks[1].text).toBe('- One\n- Two\n  1. Sub');
    expect(blocks[2].text).toBe('| Name | Score |\n| --- | --- |\n| Ann | 9 |');
    expect(blocks[3].text).toBe('Use `npm ci` first.\nThen run.');
  });

  it('with no headings, cuts ~500-token paragraph runs with paragraph_index', () => {
    const p = `<p>${'word '.repeat(300)}</p>`; // ~375 tokens each
    const { blocks } = extractArticle(sanitizeLessonHtml(p + p + p));
    const locs = blocks.map((b) => b.locator);
    expect(locs[0]).toEqual({ heading_anchor_id: null, section_title: null, paragraph_index: 0 });
    expect(locs[1]).toEqual({ heading_anchor_id: null, section_title: null, paragraph_index: 1 });
    expect(locs[2]).toEqual({ heading_anchor_id: null, section_title: null, paragraph_index: 2 });
  });

  it('drops answer-key sections and their sub-sections, counting them', () => {
    const html = sanitizeLessonHtml(
      '<h2>Lesson</h2><p>Teach.</p><h2>Answer key</h2><p>1. B</p><h3>Part 2</h3><p>2. C</p><h2>Wrap-up</h2><p>Bye.</p>',
    );
    const out = extractArticle(html);
    expect(out.quarantinedBlocks).toBe(2);
    expect(out.blocks.map((b) => b.text)).toEqual(['Teach.', 'Bye.']);
    expect(out.blocks[1].locator.heading_anchor_id).toBe('sec-4-wrap-up');
  });

  it('removes invisible characters and keeps image alt text', () => {
    const html = sanitizeLessonHtml('<p>Hid​den</p><p><img src="/uploads/course-thumbnails/0b6f2f2e-1c1a-4d4c-9c62-0e7f3b7a1a11.png" alt="Flow chart"></p>');
    expect(extractArticle(html).blocks.map((b) => b.text)).toEqual(['Hidden', '[Image: Flow chart]']);
  });

  it('empty body → no blocks', () => {
    expect(extractArticle(null).blocks).toEqual([]);
    expect(extractArticle('<p> </p>').blocks).toEqual([]);
  });
});
