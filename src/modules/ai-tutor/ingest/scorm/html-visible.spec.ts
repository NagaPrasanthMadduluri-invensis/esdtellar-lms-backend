import { snippetText, visibleText } from './html-visible';

describe('visible text of untrusted package HTML', () => {
  it('keeps headings, paragraphs, lists, tables and alt text; never scripts, styles, comments or hidden text', () => {
    const v = visibleText(`<html><head><title>Doc title</title><style>p{}</style><script>var k='secret';</script></head>
      <body><h1>Main &amp; more</h1><p>First<br>line<p>Second <b>bold</b> <img alt="A chart"><img src="x.png">
      <noscript>Enable JS</noscript><template><p>tpl</p></template><svg><text>svg text</text></svg>
      <div hidden>h1</div><span style="display:none">h2</span><p style="visibility: hidden">h3</p><p aria-hidden="true">h4</p>
      <!-- comment --><ol><li>One<li>Two</ol><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2|3</td></tr></table>
      <button>Next</button><select><option>Opt</option></select></body></html>`);
    expect(v.title).toBe('Main & more');
    expect(v.blocks).toEqual([
      { text: 'Main & more', kind: 'paragraph', heading: 1 },
      { text: 'First\nline', kind: 'paragraph' },
      { text: 'Second bold [Image: A chart]', kind: 'paragraph' },
      { text: '1. One\n2. Two', kind: 'list' },
      { text: '| A | B |\n| 1 | 2\\|3 |', kind: 'table' },
    ]);
    expect(v.quizParts).toBe(1); // the <select> itself: a page is never dropped whole
  });

  it('reads half-transparent text but not invisible text', () => {
    expect(visibleText('<p style="opacity: 0.5">faded</p><p style="opacity:0">gone</p><p style="font-size:0px">tiny</p>').blocks.map((b) => b.text)).toEqual(['faded']);
  });

  it('falls back to <title> when there is no h1/h2', () => {
    expect(visibleText('<title>Only title</title><p>x</p>').title).toBe('Only title');
  });

  it('drops forms, inputs’ containers, data-correct and quiz-named elements, each counted once', () => {
    const v = visibleText(`<body><p>Intro</p>
      <form><p>Q1?</p><input type="radio"> yes</form>
      <div class="q-wrap"><p>Q2 stem</p><label><input type="checkbox"> pick me</label></div>
      <section><span data-correct-answer="b">marked</span></section>
      <div id="feedbackPanel"><div class="answer">nested</div></div>
      <p>Outro</p></body>`);
    expect(v.blocks.map((b) => b.text)).toEqual(['Intro', 'Outro']);
    expect(v.quizParts).toBe(4);
  });

  it('removes invisible characters and tolerates broken markup', () => {
    expect(visibleText('<p>a​b<p>c <i>unclosed').blocks.map((b) => b.text)).toEqual(['ab', 'c unclosed']);
    expect(snippetText('Plain text, no tags')).toBe('Plain text, no tags');
    expect(snippetText('<p>One</p><ul><li>Two</li></ul>')).toBe('One\n- Two');
  });

  it('lists the visible local pictures and sounds of a page, never hidden or remote ones', () => {
    const v = visibleText(`<body><img src="img/a.png"><div hidden><img src="img/hidden.png"></div>
      <img src="https://cdn.example/x.png"><audio src="snd/n.mp3"></audio><video><source src="v/clip.mp4"></video>
      <audio><source src="snd/m.ogg"></audio><img src="img/a.png"></body>`);
    expect(v.media).toEqual({ images: ['img/a.png'], audio: ['snd/n.mp3', 'snd/m.ogg'] }); // a video's source is not narration
    expect(v.media.images).not.toContain('img/hidden.png');
  });
});
