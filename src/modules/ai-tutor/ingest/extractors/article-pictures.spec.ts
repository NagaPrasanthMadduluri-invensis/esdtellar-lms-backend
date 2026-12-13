import { extractArticle } from './article.extractor';

const A = '/uploads/course-thumbnails/11111111-1111-1111-1111-111111111111.png';
const B = '/uploads/course-thumbnails/22222222-2222-2222-2222-222222222222.jpg';
const KEY = '/uploads/course-thumbnails/33333333-3333-3333-3333-333333333333.webp';

const html = `
  <p>Intro paragraph about refunds.</p>
  <h2 id="sec-flow">Escalation flow</h2>
  <p>Follow the flow below.</p>
  <img src="${A}" alt="Escalation flow chart">
  <h2 id="sec-grading">Instructor notes</h2>
  <p>Do not share.</p>
  <img src="${B}">
  <h2 id="sec-more">More</h2>
  <img src="${KEY}"><img src="https://example.com/remote.png"><img src="${A}">
`;

describe('article pictures', () => {
  it('lists stored pictures of kept sections once, never remote ones or those in left-out sections', () => {
    const x = extractArticle(html);
    expect(x.pictures).toEqual([A, KEY]);
    expect(x.blocks.map((b) => b.text).join('\n')).not.toContain('Escalation flow chart —');
  });

  it('places a picture note in its section with that section\'s locator; an answer-key picture is left out', () => {
    const notes = new Map([
      [A, { kind: 'diagram' as const, text: 'Report → Lead → Manager', visual: 'Three boxes joined by arrows.' }],
      [KEY, { kind: 'slide' as const, text: 'Answer key\n1. B', visual: '' }],
    ]);
    const plain = extractArticle(html);
    const x = extractArticle(html, { pictures: notes });
    const flow = x.blocks.filter((b) => (b.locator as { heading_anchor_id: string | null }).heading_anchor_id === 'sec-1-escalation-flow').map((b) => b.text).join('\n');
    expect(flow).toContain('Report → Lead → Manager');
    expect(flow).toContain('Three boxes joined by arrows.');
    expect(x.blocks.map((b) => b.text).join('\n')).not.toContain('1. B');
    expect(x.quarantinedBlocks).toBe(plain.quarantinedBlocks + 1);
  });
});
