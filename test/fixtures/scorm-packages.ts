/**
 * Small hand-made SCORM / xAPI / cmi5 packages for the tutor's package readers
 * (v2 docs/ai-tutor/08). Written by hand to the formats doc 08 documents; no
 * real third-party package is used. Each fixture lists the strings that are
 * quiz answers, stems or feedback: none of them may reach a chunk.
 *
 * Shared by the unit specs (src/modules/ai-tutor/ingest/scorm/*.spec.ts) and
 * the e2e spec (test/ai-tutor-scorm.e2e-spec.ts, which zips one and uploads it).
 */

export interface FixturePackage {
  files: Record<string, string>;
  /** Strings that must never appear in any chunk. */
  forbidden: string[];
}

/** A JS single-quoted string literal as Storyline writes it (non-ASCII as \uXXXX). */
export function jsSingleQuoted(text: string): string {
  return `'${text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}'`;
}

const scorm12Manifest = (title: string, href: string, files: string[], extraItem = '') => `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="MANIFEST-1" version="1.0" xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2"
  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2">
  <metadata><schema>ADL SCORM</schema><schemaversion>1.2</schemaversion></metadata>
  <organizations default="ORG-1">
    <organization identifier="ORG-1">
      <title>${title}</title>
      <item identifier="ITEM-1" identifierref="RES-1" isvisible="true">
        <title>${title}</title>
        <adlcp:masteryscore>80</adlcp:masteryscore>
      </item>${extraItem}
    </organization>
  </organizations>
  <resources>
    <resource identifier="RES-1" type="webcontent" adlcp:scormtype="sco" href="${href}">
${files.map((f) => `      <file href="${f}"/>`).join('\n')}
    </resource>
  </resources>
</manifest>
`;

/* ── Rise 360 ── */

const RISE_COURSE = {
  course: {
    id: 'rise-course-1',
    title: 'Data protection basics',
    lessons: [
      {
        id: 'L1', type: 'blocks', title: 'Why privacy matters',
        items: [
          { id: 'b1', type: 'text', family: 'text', variant: 'heading paragraph',
            items: [{ heading: '<h2>Personal data</h2>', paragraph: '<p>Personal data is any information about an <strong>identifiable</strong> person.</p>' }] },
          { id: 'b2', type: 'list', family: 'list', variant: 'bulleted',
            items: [{ paragraph: '<p>Full names</p>' }, { paragraph: '<p>Work email addresses</p>' }] },
          { id: 'b3', type: 'knowledgeCheck', family: 'knowledgeCheck', variant: 'single choice',
            items: [{ title: '<p>Which item counts as personal data on its own?</p>',
              answers: [{ id: 'a1', title: 'A lone postcode district', correct: false }, { id: 'a2', title: 'An employee badge photo', correct: true }],
              feedback: '<p>Photos identify a person directly.</p>' }] },
          { id: 'b4', type: 'image', family: 'image', variant: 'centered',
            items: [{ caption: '<p>Data moves between teams every day.</p>', media: { image: { key: 'assets/flow.png', altText: 'Diagram of data flowing between three teams' } } }] },
        ],
      },
      { id: 'S1', type: 'section', title: 'The rules' },
      {
        id: 'L2', type: 'blocks', title: 'Lawful bases',
        items: [
          { id: 'b5', type: 'interactive', family: 'interactive', variant: 'accordion',
            items: [
              { title: 'Consent', description: '<p>Consent must be freely given, specific and informed.</p>' },
              { title: 'Contract', description: '<p>Processing needed to deliver a service the person asked for.</p>' },
            ] },
          { id: 'b6', type: 'interactive', family: 'interactive', variant: 'flashcard',
            items: [{ front: { description: '<p>Controller</p>' }, back: { description: '<p>Decides why personal data is processed.</p>' } }] },
          { id: 'b7', type: 'interactive', family: 'interactive', variant: 'scenario',
            items: [{ title: 'Ask the caller', choices: [{ text: 'Verify identity first', isCorrect: true }, { text: 'Read out the record', isCorrect: false }] }] },
        ],
      },
      {
        id: 'L3', type: 'blocks', title: 'Video recap',
        items: [{ id: 'b8', type: 'multimedia', family: 'multimedia', variant: 'video', items: [{ media: { video: { originalUrl: 'assets/recap.mp4' } } }] }],
      },
      {
        id: 'Q1', type: 'quiz', title: 'Final quiz',
        questions: [
          { id: 'q1', type: 'MULTIPLE_CHOICE', title: 'What is a data breach?',
            answers: [{ title: 'Losing a laptop holding customer records', correct: true }, { title: 'Taking a lunch break', correct: false }] },
          { id: 'q2', type: 'MATCHING', title: 'Match each term',
            answers: [{ title: 'GDPR', matchTitle: 'A European Union regulation' }] },
        ],
      },
    ],
  },
};

export function riseFixture(variant: 'runtime-data' | 'deserialize' = 'runtime-data'): FixturePackage {
  const b64 = Buffer.from(JSON.stringify(RISE_COURSE), 'utf8').toString('base64');
  const files: Record<string, string> = {
    'imsmanifest.xml': scorm12Manifest('Data protection basics', 'scormdriver/indexAPI.html', ['scormdriver/indexAPI.html', 'scormcontent/index.html']),
    'scormdriver/indexAPI.html': '<html><head><title>Data protection basics</title><script src="scormdriver.js"></script></head><body><iframe src="../scormcontent/index.html"></iframe></body></html>',
    'scormdriver/scormdriver.js': 'function LMSInitialize(){ return "true"; }',
    'scormcontent/lib/main.bundle.js': '/* player */',
    'scormcontent/assets/flow.png': 'PNG',
    'scormcontent/assets/recap.mp4': 'MP4',
  };
  if (variant === 'runtime-data') {
    files['scormcontent/index.html'] = '<html><head><title>Rise</title><script src="lib/runtime-data.js"></script></head><body><div id="app"></div></body></html>';
    files['scormcontent/lib/runtime-data.js'] = `window.__jsonp && __jsonp("course-data", "${b64}");`;
  } else {
    files['scormcontent/index.html'] =
      `<html><head><title>Rise</title></head><body><div id="app"></div><script>window.courseData = deserialize("${b64}");</script></body></html>`;
  }
  return {
    files,
    forbidden: [
      'Which item counts as personal data on its own', 'A lone postcode district', 'An employee badge photo',
      'Photos identify a person directly', 'Verify identity first', 'Read out the record',
      'What is a data breach', 'Losing a laptop holding customer records', 'Taking a lunch break',
      'A European Union regulation', 'Match each term',
    ],
  };
}

/* ── Storyline 360 ── */

const storylineSlide = (slide: object) => `window.globalProvideData('slide', ${jsSingleQuoted(JSON.stringify(slide))});`;

export function storylineFixture(): FixturePackage {
  const data = {
    title: 'Customer escalations',
    scenes: [
      {
        id: '6A', title: 'Handling complaints',
        // Scene order differs from the player order on purpose: slideMap wins.
        slides: [
          { id: '5a2', title: 'Escalation steps', lmsId: 'Slide2' },
          { id: '5a1', title: 'Welcome', lmsId: 'Slide1' },
          { id: '5a3', title: 'Our team at work', lmsId: 'Slide3' },
        ],
      },
      {
        id: '6B', title: 'Practice',
        slides: [
          { id: '5b1', title: 'Question 1', lmsId: 'MultiChoice_1' },
          { id: '5b2', title: 'Refund owners', lmsId: 'Slide5' },
          { id: '5b3', title: 'Results', lmsId: 'Slide6', kind: 'result' },
        ],
      },
    ],
    quizzes: [{ id: 'quiz1', passingScore: 80, slides: ['5b1', '5b2'] }],
    slideMap: {
      slideRefs: ['5a1', '5a2', '5a3', '5b1', '5b2', '5b3'].map((id) => ({ type: 'slide', id: `_player.${id.startsWith('5a') ? '6A' : '6B'}.${id}` })),
    },
  };
  const files: Record<string, string> = {
    'imsmanifest.xml': scorm12Manifest('Customer escalations', 'index_lms.html', ['index_lms.html', 'story.html']),
    'index_lms.html': '<html><head><title>Customer escalations</title><script src="lms/scormdriver.js"></script></head><body><div id="preso"></div></body></html>',
    'story.html': '<html><head><title>Customer escalations</title></head><body><script>var player = new Player();</script></body></html>',
    'html5/data/js/data.js': `window.globalProvideData('data', ${jsSingleQuoted(JSON.stringify(data))});`,
    'html5/data/js/5a1.js': storylineSlide({
      id: '5a1',
      slideLayers: [{ objects: [
        { kind: 'vectorshape', accType: 'text', altText: 'Welcome to customer escalations', states: [{ altText: 'Welcome to customer escalations' }] },
        { kind: 'image', altText: 'A smiling agent at a desk' },
      ] }],
      notes: '<p>Say hello and explain the café rule.</p>',
    }),
    'html5/data/js/5a2.js': storylineSlide({
      id: '5a2',
      slideLayers: [{ objects: [
        { kind: 'vectorshape', altText: 'Step 1: Listen and acknowledge the problem.' },
        { kind: 'vectorshape', altText: 'Step 2: Call the shift lead.' },
        { kind: 'vectorshape', altText: "Step 3: Log the case within 24 hours. Don't promise refunds." },
      ] }],
    }),
    'html5/data/js/5a3.js': storylineSlide({ id: '5a3', slideLayers: [{ objects: [{ kind: 'image', imagelib: [{ url: 'story_content/team.jpg' }] }] }], audiolib: [{ url: 'story_content/narration.mp3' }] }),
    'html5/data/js/5b1.js': storylineSlide({
      id: '5b1',
      slideLayers: [{ objects: [{ kind: 'vectorshape', altText: 'Who approves a goodwill credit?' }] }],
      interactions: [{ id: 'Q1', type: 'choice', choices: [{ lmstext: 'The duty manager', status: 'correct' }, { lmstext: 'Any agent', status: 'incorrect' }] }],
    }),
    'html5/data/js/5b2.js': storylineSlide({
      id: '5b2',
      slideLayers: [{ objects: [
        { kind: 'vectorshape', altText: 'Which team owns refunds?' },
        { kind: 'button', altText: 'Billing desk', data: { status: 'correct' } },
        { kind: 'button', altText: 'Front reception', data: { status: 'incorrect' } },
      ] }],
    }),
    'html5/data/js/5b3.js': storylineSlide({ id: '5b3', slideLayers: [{ objects: [{ kind: 'vectorshape', altText: 'You passed with a score of 80 percent' }] }] }),
    'story_content/team.jpg': 'JPG',
    'story_content/narration.mp3': 'MP3',
  };
  return {
    files,
    forbidden: [
      'Who approves a goodwill credit', 'The duty manager', 'Any agent',
      'Which team owns refunds', 'Billing desk', 'Front reception', 'You passed with a score',
    ],
  };
}

/* ── H5P Course Presentation exported as SCORM ── */

export function h5pFixture(): FixturePackage {
  const text = (html: string) => ({ library: 'H5P.AdvancedText 1.1', params: { text: html } });
  const content = {
    presentation: {
      slides: [
        { keywords: [{ main: 'Fire safety basics' }], elements: [
          { x: 0, y: 0, action: text('<h2>Fire safety basics</h2><p>Know where your nearest exit is.</p>') },
          { x: 0, y: 50, action: { library: 'H5P.Image 1.1', params: { alt: 'Floor plan with the fire exits marked' } } },
        ] },
        { keywords: [{ main: 'Practice' }], elements: [
          { action: text('<p>Try these before moving on.</p>') },
          { action: { library: 'H5P.MultiChoice 1.16', params: {
            question: '<p>Where is the assembly point?</p>',
            answers: [{ text: '<div>Car park bay twelve</div>', correct: true, tipsAndFeedback: { chosenFeedback: 'Yes, bay twelve.' } }, { text: '<div>The canteen</div>', correct: false }],
          } } },
          { action: { library: 'H5P.Blanks 1.14', params: {
            text: '<p>Fill in the blanks.</p>',
            questions: ['<p>Never use the *passenger elevator* in a fire.</p>', '<p>Report a fire on extension *4477*.</p>'],
          } } },
        ] },
        { keywords: [{ main: 'Extinguishers' }], elements: [
          { action: { library: 'H5P.Accordion 1.0', params: { panels: [
            { title: 'Water', content: text('<p>Water extinguishers are for paper and wood.</p>') },
            { title: 'Carbon dioxide', content: text('<p>CO2 extinguishers are for electrical fires.</p>') },
          ] } } },
        ] },
        { elements: [{ action: { library: 'H5P.Shape 1.0', params: { type: 'rectangle' } } }] },
      ],
    },
  };
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Fire safety', 'index.html', ['index.html', 'h5p.json', 'content/content.json']),
      'index.html': '<html><head><title>Fire safety</title><script src="h5p-core.js"></script></head><body><div class="h5p-content" data-content-id="1"></div></body></html>',
      'h5p.json': JSON.stringify({ title: 'Fire safety', mainLibrary: 'H5P.CoursePresentation', language: 'en' }),
      'content/content.json': JSON.stringify(content),
    },
    forbidden: ['Where is the assembly point', 'Car park bay twelve', 'The canteen', 'Yes, bay twelve', 'passenger elevator', '4477'],
  };
}

/** The same content inlined in the page as `H5PIntegration = {…}` (Lumi-style export). */
export function h5pInlineFixture(): FixturePackage {
  const base = h5pFixture();
  const integration = {
    url: '/h5p',
    contents: {
      'cid-1': { library: 'H5P.CoursePresentation 1.25', title: 'Fire safety', jsonContent: base.files['content/content.json'] },
    },
  };
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Fire safety', 'index.html', ['index.html']),
      'index.html': `<html><head><title>Fire safety</title><script>var H5PIntegration = ${JSON.stringify(integration)};</script></head><body><div class="h5p-content"></div></body></html>`,
    },
    forbidden: base.forbidden,
  };
}

/* ── Hand-built HTML (Rustici-golf style), SCORM 2004 with a graded SCO ── */

export function handBuiltFixture(): FixturePackage {
  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="golf" version="1" xmlns="http://www.imsglobal.org/xsd/imscp_v1p1"
  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_v1p3" xmlns:imsss="http://www.imsglobal.org/xsd/imsss">
  <metadata><schema>ADL SCORM</schema><schemaversion>2004 3rd Edition</schemaversion></metadata>
  <organizations default="golf_org">
    <organization identifier="golf_org">
      <title>Golf explained</title>
      <item identifier="basics_item" identifierref="basics_res"><title>Golf basics</title></item>
      <item identifier="scoring_item" identifierref="scoring_res"><title>Scoring</title></item>
      <item identifier="assessment_item" identifierref="assessment_res">
        <title>Golf final check</title>
        <imsss:sequencing>
          <imsss:objectives>
            <imsss:primaryObjective objectiveID="pass" satisfiedByMeasure="true">
              <imsss:minNormalizedMeasure>0.7</imsss:minNormalizedMeasure>
            </imsss:primaryObjective>
          </imsss:objectives>
        </imsss:sequencing>
      </item>
    </organization>
  </organizations>
  <resources>
    <resource identifier="basics_res" type="webcontent" adlcp:scormType="sco" href="basics/index.html">
      <file href="basics/index.html"/><file href="basics/clubs.html"/><file href="basics/questions.js"/>
      <dependency identifierref="common"/>
    </resource>
    <resource identifier="scoring_res" type="webcontent" adlcp:scormType="sco" xml:base="scoring/" href="scoring.html">
      <file href="scoring.html"/><file href="quiz.html"/><file href="handicap.html"/>
    </resource>
    <resource identifier="assessment_res" type="webcontent" adlcp:scormType="sco" href="assessment/assess.html">
      <file href="assessment/assess.html"/>
    </resource>
    <resource identifier="common" type="webcontent" adlcp:scormType="asset">
      <file href="shared/style.css"/><file href="shared/api.js"/>
    </resource>
  </resources>
</manifest>
`;
  return {
    files: {
      'imsmanifest.xml': manifest,
      'basics/index.html': `<!DOCTYPE html><html><head><title>Golf explained</title><style>.secret{color:red}</style>
<script>var answer = 'Par three is the shortest hole';</script></head>
<body><h1>Golf basics</h1><p>Golf is played over 18 holes &amp; the lowest score wins.
<p>Each hole has a par.<div style="display: none">Hidden helper text</div>
<img src="tee.png" alt="A golfer teeing off"><!-- note: the answer is eagle --></body></html>`,
      'basics/clubs.html': `<html><head><title>Golf explained</title></head><body>
<h1>Clubs</h1><ul><li>Driver for long shots<li>Putter on the green</ul>
<form id="check"><p>Which club is used on the green?</p>
<label><input type="radio" name="q1" value="a"> The long-shaft club</label>
<label><input type="radio" name="q1" value="b"> The flat-faced club</label></form>
<div class="feedback">Correct, well done on the clubs.</div>
<p aria-hidden="true">Screen-reader hidden aside</p>
</body></html>`,
      'basics/questions.js': 'test.AddQuestion(new Question("q1", "How many holes in a round?", QUESTION_TYPE_CHOICE, ["9", "18"], "Eighteen holes exactly", "obj_holes"));',
      'shared/style.css': 'body { font-family: sans-serif; }',
      'shared/api.js': 'function findAPI(){}',
      'scoring/scoring.html': `<html><head><title>Golf explained</title></head><body><h2>Scoring terms</h2>
<table><tr><th>Term</th><th>Meaning</th></tr><tr><td>Birdie</td><td>One under par</td></tr><tr><td>Bogey</td><td>One over par</td></tr></table>
</body></html>`,
      'scoring/quiz.html': '<html><body><h1>Scoring quiz</h1><p>An albatross is three under par.</p></body></html>',
      'scoring/handicap.html': '<html><body><img src="chart.png"></body></html>',
      'assessment/assess.html': '<html><body><h1>Final check</h1><p>The final answer is eagle.</p></body></html>',
    },
    forbidden: [
      'Par three is the shortest hole', 'Hidden helper text', 'the answer is eagle', 'Which club is used on the green',
      'The long-shaft club', 'The flat-faced club', 'Correct, well done', 'Eighteen holes exactly',
      'An albatross is three under par', 'The final answer is eagle', 'Screen-reader hidden aside', '.secret',
    ],
  };
}

/* ── cmi5 with a remote AU ── */

export function cmi5Fixture(opts: { localAu?: boolean } = { localAu: true }): FixturePackage {
  const local = opts.localAu !== false;
  return {
    files: {
      'cmi5.xml': `<?xml version="1.0" encoding="utf-8"?>
<courseStructure xmlns="https://w3id.org/xapi/profiles/cmi5/v1/CourseStructure.xsd">
  <course id="https://example.test/course/forklift">
    <title><langstring lang="en-US">Forklift safety</langstring></title>
    <description><langstring lang="en-US">Driving safely</langstring></description>
  </course>
  <block id="https://example.test/block/1">
    <title><langstring lang="en-US">Module one</langstring></title>
    ${local ? `<au id="https://example.test/au/intro" moveOn="Completed">
      <title><langstring lang="en-US">Before you drive</langstring></title>
      <description><langstring lang="en-US">Checks</langstring></description>
      <url>intro/index.html</url>
    </au>` : ''}
    <au id="https://example.test/au/remote" moveOn="Passed" masteryScore="0.8">
      <title><langstring lang="en-US">Driving test</langstring></title>
      <url>https://content.example.test/forklift/au2/index.html</url>
    </au>
  </block>
</courseStructure>
`,
      ...(local ? { 'intro/index.html': '<html><head><title>Before you drive</title></head><body><h1>Daily checks</h1><p>Check the forks, chains and tyres before every shift.</p></body></html>' } : {}),
    },
    forbidden: [],
  };
}

/* ── Tin Can (tincan.xml) with an interaction activity ── */

export function tincanFixture(): FixturePackage {
  return {
    files: {
      'tincan.xml': `<?xml version="1.0" encoding="utf-8"?>
<tincan xmlns="http://projecttincan.com/tincan.xsd">
  <activities>
    <activity id="https://example.test/ladders" type="http://adlnet.gov/expapi/activities/course">
      <name lang="en-US">Ladder safety</name>
      <description lang="en-US">Using ladders</description>
      <launch lang="en-us">index.html</launch>
    </activity>
    <activity id="https://example.test/ladders/q1" type="http://adlnet.gov/expapi/activities/cmi.interaction">
      <name lang="en-US">Angle question</name>
      <interactionType>choice</interactionType>
      <correctResponsePatterns><correctResponsePattern>seventy-five degrees</correctResponsePattern></correctResponsePatterns>
    </activity>
  </activities>
</tincan>
`,
      'index.html': '<html><head><title>Ladder safety</title></head><body><h1>Ladder safety</h1><p>Keep three points of contact.</p></body></html>',
    },
    forbidden: ['seventy-five degrees', 'Angle question'],
  };
}

/* ── Elucidat-style launcher (content hosted elsewhere) ── */

export function launcherFixture(): FixturePackage {
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Leadership essentials', 'launch.html', ['launch.html', 'launcher.js']),
      'launch.html': '<html><head><title>Leadership essentials</title><script src="launcher.js"></script></head><body><p>Loading your course…</p></body></html>',
      'launcher.js': 'var config = { launch_url: "https://learning.example-hosted.test/c/abc123", api: window.parent.API };',
    },
    forbidden: [],
  };
}
