import { hasLessonBody, headingAnchors, sanitizeLessonHtml } from './lesson-html';

const IMG = '/uploads/course-thumbnails/0b7c1e9a-5a8f-4d2e-9a51-1f8e1c2d3b4a.png';

describe('sanitizeLessonHtml', () => {
  it('keeps headings, lists, emphasis and tables', () => {
    const html = '<h2>Title</h2><p><strong>b</strong> <em>i</em></p><ul><li>one</li></ul>'
      + '<table><thead><tr><th>h</th></tr></thead><tbody><tr><td>c</td></tr></tbody></table>';
    expect(sanitizeLessonHtml(html)).toBe(html);
  });

  it('strips script tags with their contents and inline event handlers', () => {
    const out = sanitizeLessonHtml('<p onclick="steal()">hi<script>alert(1)</script></p><img src=x onerror=alert(1)>');
    expect(out).toBe('<p>hi</p>');
    expect(out).not.toMatch(/script|onclick|onerror|alert/);
  });

  it('drops style, iframe and javascript: links', () => {
    const out = sanitizeLessonHtml('<style>p{}</style><iframe src="https://e.test"></iframe><a href="javascript:alert(1)">x</a><p style="color:red">y</p>');
    expect(out).not.toMatch(/style|iframe|javascript/);
    expect(out).toContain('<p>y</p>');
  });

  it('forces links to open safely in a new tab', () => {
    expect(sanitizeLessonHtml('<a href="https://example.test" target="_self" rel="opener">x</a>'))
      .toBe('<a href="https://example.test" target="_blank" rel="noopener noreferrer">x</a>');
  });

  it('keeps images from our own storage only', () => {
    expect(sanitizeLessonHtml(`<img src="${IMG}" alt="a">`)).toBe(`<img src="${IMG}" alt="a" />`);
    expect(sanitizeLessonHtml('<img src="https://tracker.test/p.gif">')).toBe('');
    expect(sanitizeLessonHtml('<img src="//tracker.test/p.gif">')).toBe('');
    expect(sanitizeLessonHtml('<img src="data:image/png;base64,AAAA">')).toBe('');
  });
});

describe('hasLessonBody', () => {
  it('needs text or an image', () => {
    expect(hasLessonBody('<p> </p><br />')).toBe(false);
    expect(hasLessonBody('<p>&nbsp;</p>')).toBe(false);
    expect(hasLessonBody(null)).toBe(false);
    expect(hasLessonBody('<p>Hello</p>')).toBe(true);
    expect(hasLessonBody(`<img src="${IMG}" />`)).toBe(true);
  });
});

describe('headingAnchors', () => {
  it('adds position + slug ids to H1–H3 only', () => {
    const { html, headings } = headingAnchors(
      '<h1>Intro</h1><p>x</p><h2>Core <em>concepts</em></h2><h4>Small</h4><h3>Café &amp; Tea</h3>',
    );
    expect(html).toBe(
      '<h1 id="sec-1-intro">Intro</h1><p>x</p><h2 id="sec-2-core-concepts">Core <em>concepts</em></h2>'
        + '<h4>Small</h4><h3 id="sec-3-cafe-tea">Café &amp; Tea</h3>',
    );
    expect(headings).toEqual([
      { id: 'sec-1-intro', level: 1, text: 'Intro' },
      { id: 'sec-2-core-concepts', level: 2, text: 'Core concepts' },
      { id: 'sec-3-cafe-tea', level: 3, text: 'Café & Tea' },
    ]);
  });

  it('is stable across calls and unique for repeated headings', () => {
    const body = '<h2>Summary</h2><p>a</p><h2>Summary</h2>';
    const a = headingAnchors(body);
    expect(a.headings.map((h) => h.id)).toEqual(['sec-1-summary', 'sec-2-summary']);
    expect(headingAnchors(body).html).toBe(a.html);
  });

  it('replaces any id already on a heading and handles empty or symbol-only text', () => {
    const { html } = headingAnchors('<h2 id="evil">!!!</h2>');
    expect(html).toBe('<h2 id="sec-1-section">!!!</h2>');
    expect(headingAnchors(null)).toEqual({ html: '', headings: [] });
  });

  it('caps the slug at 40 characters without a trailing dash', () => {
    const { headings } = headingAnchors(`<h2>${'word '.repeat(20)}</h2>`);
    expect(headings[0].id.length).toBeLessThanOrEqual('sec-1-'.length + 40);
    expect(headings[0].id.endsWith('-')).toBe(false);
  });
});
