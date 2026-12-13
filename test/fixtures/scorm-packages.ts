/**
 * Small hand-made SCORM / xAPI / cmi5 packages for the tutor's package readers
 * (v2 docs/ai-tutor/08). Written by hand to the formats doc 08 documents; no
 * real third-party package is used. Each fixture lists the strings that are
 * quiz answers, stems or feedback: none of them may reach a chunk.
 *
 * Shared by the unit specs (src/modules/ai-tutor/ingest/scorm/*.spec.ts) and
 * the e2e spec (test/ai-tutor-scorm.e2e-spec.ts, which zips one and uploads it).
 */
import { deflateSync } from 'node:zlib';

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

/* ────────────────────────────────────────────────────────────────────────────
 * Shapes seen in published packages (2026-12-12 check against public samples:
 * Storyline 3.13–3.73, Rise SCORM 1.2 and web exports, ADL cmi5 examples, the
 * Rustici Tin Can golf example, Lectora, iSpring's Player-SDK sample). Only the
 * STRUCTURE is reproduced; every word below is invented.
 * ──────────────────────────────────────────────────────────────────────────── */

/** Storyline as published: message scenes, interactions on data.js, a question bank, a results slide. */
export function storylinePublishedFixture(): FixturePackage {
  const choice = (lmstext: string) => ({ kind: 'choice', id: `choice_${lmstext.length}`, lmstext });
  const interaction = (lmsId: string, choices: string[]) => [{
    kind: 'interaction', id: `i_${lmsId}`, lmsId, lmstext: lmsId, type: lmsId.toLowerCase(), maxpoints: 10,
    issurvey: false, choices: choices.map(choice), responseDefinition: { actions: [] },
  }];
  const slide = (id: string, title: string, n: number, extra: object = {}) =>
    ({ kind: 'slide', id, title, lmsId: `Slide${n}`, html5url: `html5/data/js/${id}.js`, ...extra });
  const data = {
    scenes: [
      { id: 'MsgScene_x1', isMessageScene: true, slides: [{ kind: 'slide', id: 'InvalidPromptSlide', title: '<p>Invalid Answer</p>', lmsId: '' }] },
      { id: 'PromptScene', isMessageScene: true, slides: [{ kind: 'slide', id: 'ResumePromptSlide', title: '<p>Resume</p>', lmsId: '' }] },
      { id: 'sc1', isMessageScene: false, slides: [
        slide('s1', 'Welcome', 1),
        slide('s2', 'Stages of the kiln safety assessment', 2),
        slide('s3', 'Multiple Choice', 3, { interactions: interaction('MultiChoice', ['Glaze before firing', 'Open the lid at once']) }),
      ] },
      { id: 'sc2', isMessageScene: false, slidedraws: [{ kind: 'slidedraw', lmsId: 'QuestionDraw1', sliderefs: [{ id: 'bank1' }, { id: 'bank2' }] }], slides: [
        slide('s4', 'Assessment', 1),
        slide('s5', 'Results Slide', 3),
      ] },
    ],
    slideBank: { slides: [
      { kind: 'slide', id: 'bank1', title: 'Multiple Response', html5url: 'html5/data/js/bank1.js', interactions: interaction('MultiResponse', ['Thermal gloves', 'Paper mask']) },
      { kind: 'slide', id: 'bank2', title: 'True/False', html5url: 'html5/data/js/bank2.js', interactions: interaction('TrueFalse', ['True', 'False']) },
    ] },
    quizzes: [{ kind: 'quiz', id: 'qz1', lmstext: 'Kiln course', passPercent: 80, sliderefs: [{ id: '_player.sc2.QuestionDraw1' }] }],
    slideMap: { slideRefs: ['MsgScene_x1.InvalidPromptSlide', 'PromptScene.ResumePromptSlide', 'sc1.s1', 'sc1.s2', 'sc1.s3', 'sc2.s4', 'sc2.s5']
      .map((id) => ({ kind: 'slideref', id, type: 'slide' })) },
  };
  const vs = (altText: string, extra: object = {}) => ({ kind: 'vectorshape', accType: 'text', data: { vectorData: { altText } }, ...extra });
  const img = (altText: string) => ({ kind: 'vectorshape', accType: 'image', imagelib: [{ altText }], data: { vectorData: { altText } } });
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Kiln safety', 'index_lms.html', ['index_lms.html', 'story.html']),
      'index_lms.html': '<html><head><title>Kiln safety</title><script src="lms/scormdriver.js"></script></head><body></body></html>',
      'story.html': '<html><head><title>Kiln safety</title></head><body></body></html>',
      'meta.xml': '<meta><project title="Kiln safety"/><application name="Articulate Storyline" version="3.15.0.0"/></meta>',
      'html5/data/js/data.js': `window.globalProvideData('data', ${jsSingleQuoted(JSON.stringify(data))});`,
      'html5/data/js/s1.js': storylineSlide({ slideLayers: [{ objects: [
        img('UI-banner.png'), vs('Kiln safety'), vs('Count: ^%^gblVisited^%^'), vs('%_player.Transcript%'), vs('Rectangle 23'),
        vs('Text Box 2'), vs('Page 01 of 05'), vs('01'), img('image 1 (3).png'),
        vs('Kilns reach temperatures above one thousand degrees, so every step here matters.'),
        { kind: 'vectorshape', accType: 'text', states: [{ data: { vectorData: { altText: 'Kilns reach temperatures above one thousand degrees, so every step here matters.' } } }] },
      ] }] }),
      'html5/data/js/s2.js': storylineSlide({ slideLayers: [{ objects: [vs('Stage one: inspect the shelves for cracks.'), vs('Chevron 4'), vs('Up Arrow 1')] }] }),
      'html5/data/js/s3.js': storylineSlide({ slideLayers: [
        { objects: [vs('What must you do before loading the kiln?'), vs('Glaze before firing'), vs('Open the lid at once')] },
        { objects: [vs('That is right, well spotted.')] },
        { objects: [vs('Not quite, look again at stage two.')] },
      ] }),
      'html5/data/js/bank1.js': storylineSlide({ slideLayers: [{ objects: [vs('Which items protect your hands?'), vs('Thermal gloves'), vs('Paper mask')] }] }),
      'html5/data/js/bank2.js': storylineSlide({ slideLayers: [{ objects: [vs('A kiln may be opened while hot.')] }] }),
      'html5/data/js/s4.js': storylineSlide({ slideLayers: [{ objects: [vs('You will now answer five questions.')] }] }),
      'html5/data/js/s5.js': storylineSlide({
        slideLayers: [{ objects: [vs('Your Score:'), vs('Review Quiz', { events: [{ kind: 'onrelease', actions: [{ kind: 'setdrawreview', quizRef: { type: 'string', value: '_player.qz1' } }] }] })] }],
        events: [{ kind: 'ontimelinestart', actions: [{ kind: 'setquizcomplete', id: '_player.qz1.EvaluateQuiz' }] }],
      }),
    },
    forbidden: [
      'Glaze before firing', 'Open the lid at once', 'What must you do before loading the kiln', 'That is right, well spotted',
      'Not quite, look again', 'Which items protect your hands', 'Thermal gloves', 'Paper mask', 'A kiln may be opened while hot',
      'You will now answer five questions', 'Your Score', 'Review Quiz', 'Invalid Answer', 'Resume',
      'UI-banner.png', 'gblVisited', 'Transcript', 'Rectangle 23', 'Text Box 2', 'Page 01 of 05', 'image 1 (3).png', 'Chevron 4', 'Up Arrow 1',
    ],
  };
}

/** Rise as published: und.js, a scenario with responses, a sorting activity, a Storyline block, a typed quiz lesson. */
export function risePublishedFixture(layout: 'scorm' | 'web' = 'scorm'): FixturePackage {
  const root = layout === 'scorm' ? 'scormcontent/' : '';
  const course = { course: { title: 'Pottery studio', lessons: [
    { id: 'sec', type: 'section', title: 'Getting started' },
    { id: 'L1', type: 'blocks', title: 'Your first day', items: [
      { id: 'b1', type: 'text', family: 'text', variant: 'paragraph', items: [{ paragraph: '<p>Clay must be wedged to push out air bubbles.</p>' }] },
      { id: 'b2', type: 'interactive', family: 'interactive-fullscreen', variant: 'scenario', items: [
        { id: 'sceneA', title: 'Skip wedging entirely', slides: [
          { id: 'x1', type: 'text', title: 'Meet Rowan', description: '<p>Rowan is preparing clay for the wheel.</p>', responses: [] },
          { id: 'x2', type: 'dialogue', title: null, description: '<p>What should Rowan do first?</p>', responses: [
            { id: 'r1', action: 'continue', description: '<p>Wedge the clay for two minutes</p>', feedback: '<p>Good call, the bubbles are gone.</p>', nextSlide: null },
            { id: 'r2', action: 'tryAgain', description: '<p>Start throwing straight away</p>', feedback: '<p>The pot cracked in the kiln.</p>', nextSlide: null },
          ] },
        ] },
      ] },
      { id: 'b3', type: 'interactive', family: 'interactive-fullscreen', variant: 'sorting', piles: [{ id: 1, title: 'Studio rules' }, { id: 2, title: 'Bad habits' }], items: [
        { id: 'p1', title: 'Cover unused clay with plastic', pileId: 1 }, { id: 'p2', title: 'Leaving tools in the slip bucket', pileId: 2 },
      ] },
      { id: 'b4', type: 'interactive', family: '360', variant: 'storyline', items: [{ id: 'sl', media: { storyline: {
        src: 'Blk01/story.html', meta: { slides: [{ id: 'k1', title: 'Which glaze is food safe?' }] },
      } } }] },
    ] },
    { id: 'Q1', type: 'quiz', title: 'Lesson 1 check for understanding', items: [
      { id: 'q1', type: 'MULTIPLE_CHOICE', title: '<p>How long should clay be wedged?</p>', answers: [{ id: 'a', title: 'About two minutes', correct: true }] },
      { id: 'q2', type: 'MULTIPLE_CHOICE', title: '<p>Where do scraps go?</p>', answers: [{ id: 'b', title: 'The reclaim bin', correct: true }] },
    ] },
  ] } };
  const b64 = Buffer.from(JSON.stringify(course), 'utf8').toString('base64');
  const block = {
    scenes: [
      { id: 'MsgScene_b', isMessageScene: true, slides: [{ id: 'InvalidPromptSlide', title: 'Invalid Answer' }] },
      { id: 'bs1', slides: [
        { kind: 'slide', id: 'k0', title: 'Glazes', lmsId: 'Slide1' },
        { kind: 'slide', id: 'k1', title: 'Which glaze is food safe?', lmsId: 'Slide2', interactions: [{ kind: 'interaction', lmsId: 'MultiChoice', choices: [{ lmstext: 'The lead-free clear glaze' }] }] },
      ] },
    ],
  };
  const files: Record<string, string> = {
    [`${root}index.html`]: '<html><head><title>Pottery studio</title></head><body><div id="app"></div></body></html>',
    [`${root}locales/und.js`]: `window.__resolveJsonp("course:und","${b64}")`,
    [`${root}lib/rise/abc123.js`]: '/* player */',
    [`${root}assets/Blk01/story.html`]: '<html><body></body></html>',
    [`${root}assets/Blk01/html5/data/js/data.js`]: `window.globalProvideData('data', ${jsSingleQuoted(JSON.stringify(block))});`,
    [`${root}assets/Blk01/html5/data/js/k0.js`]: storylineSlide({ slideLayers: [{ objects: [{ kind: 'vectorshape', accType: 'text', data: { vectorData: { altText: 'Glazes turn to glass in the kiln.' } } }] }] }),
    [`${root}assets/Blk01/html5/data/js/k1.js`]: storylineSlide({ slideLayers: [{ objects: [{ kind: 'vectorshape', data: { vectorData: { altText: 'The lead-free clear glaze' } } }] }] }),
  };
  if (layout === 'scorm') {
    files['imsmanifest.xml'] = scorm12Manifest('Pottery studio', 'scormdriver/indexAPI.html', ['scormdriver/indexAPI.html', 'scormdriver/goodbye.html', 'scormcontent/index.html']);
    files['scormdriver/indexAPI.html'] = '<html><body><iframe src="../scormcontent/index.html"></iframe></body></html>';
    files['scormdriver/goodbye.html'] = '<html><body><p>Thank you for exiting the content.</p></body></html>';
  }
  return {
    files,
    forbidden: [
      'Wedge the clay for two minutes', 'Start throwing straight away', 'Good call', 'The pot cracked', 'Skip wedging entirely',
      'Cover unused clay with plastic', 'Leaving tools in the slip bucket', 'Studio rules', 'Bad habits',
      'Which glaze is food safe', 'The lead-free clear glaze', 'How long should clay be wedged', 'About two minutes',
      'Where do scraps go', 'The reclaim bin', 'Invalid Answer', 'Thank you for exiting',
    ],
  };
}

/** ADL-style cmi5: AUs share one page (`index.html?pages=N`), each screen a titled template; a clip in the package. */
export function cmi5TemplatesFixture(): FixturePackage {
  const au = (n: string, title: string) => `
  <au id="https://example.test/rocks/${n}" moveOn="CompletedOrPassed">
    <title><langstring lang="en-US">${title}</langstring></title>
    <url>index.html?pages=${n}&amp;complete=launch</url>
  </au>`;
  const tpl = (id: string, title: string, body: string, attrs = '') =>
    `<script id="${id}" class="contentpage" type="text/template" data-title="${title}"${attrs}>${body}</script>`;
  return {
    files: {
      'cmi5.xml': `<?xml version="1.0" encoding="utf-8"?>
<courseStructure xmlns="https://w3id.org/xapi/profiles/cmi5/v1/CourseStructure.xsd">
  <course id="https://example.test/rocks"><title><langstring lang="en-US">Rocks</langstring></title></course>${au('1', 'Kinds of rock')}${au('2', 'Weathering')}${au('quiz', 'Quiz')}
</courseStructure>
`,
      'index.html': `<!DOCTYPE html><html><head><title>Rocks</title><script src="js/course.js"></script></head><body>
<div id="shell"><p>Progress (resets every launch): 0%</p></div>
${tpl('page1', 'Kinds of rock', '<h2>Kinds of rock</h2><p>Basalt forms when lava cools quickly.</p><p><%= learnerName %></p>')}
${tpl('page2', 'Weathering', '<h2>Weathering</h2><p>Frost splits rock along its cracks.</p><video src="video/frost.mp4"></video>')}
${tpl('pagequiz', 'Quiz', '<div class="quiz" role="form"><label id="q0">Which rock floats on water?</label><input type="radio" name="q0" value="pumice" data-correct="yes"><label>Pumice stone</label></div>', ' data-quiz-id="quiz1"')}
<script>var x = "Script text never read";</script></body></html>`,
      'js/course.js': 'function next(){}',
      'video/frost.mp4': 'MP4',
    },
    forbidden: ['Which rock floats on water', 'Pumice stone', 'Script text never read', 'learnerName', 'Progress (resets'],
  };
}

/** Tin Can golf style: tincan.xml launches index.html; the pages sit in folders; the quiz is a template page. */
export function tincanFoldersFixture(): FixturePackage {
  return {
    files: {
      'tincan.xml': `<?xml version="1.0" encoding="utf-8"?>
<tincan xmlns="http://projecttincan.com/tincan.xsd"><activities>
  <activity id="https://example.test/bowls" type="http://adlnet.gov/expapi/activities/course">
    <name>Lawn bowls</name><launch lang="en-us">index.html</launch>
  </activity>
</activities></tincan>
`,
      'index.html': '<html><head><title>Lawn bowls</title></head><body><h1>Lawn bowls</h1><p>Choose a topic.</p></body></html>',
      'Rules/Jack.html': '<html><head><title>The jack</title></head><body><h1>The jack</h1><p>The small white ball is called the jack.</p></body></html>',
      'Rules/questions.js': 'test.AddQuestion(new Question("q1", "What colour is the jack?", "choice", ["white"], "white", "obj"));',
      'assessmenttemplate.html': '<html><head><title>Assessment</title></head><body><h1>Knowledge Check</h1><p>Only shown during the test.</p></body></html>',
    },
    forbidden: ['What colour is the jack', 'Knowledge Check', 'Only shown during the test'],
  };
}

/** Lectora as published: text boxes as `addInnerText('…')` strings; a question page with ObjInline('qu…'). */
export function lectoraFixture(): FixturePackage {
  const page = (title: string, body: string) => `<html><head><title>${title}</title>
<script src="trivantis.js"></script><script src="trivantis-inline.js"></script></head>
<body onfocus="trivOnFocus()"><script>
${body}
</script></body></html>`;
  const text = (id: string, html: string) =>
    `${id} = new ObjText('${id}',null,223,121,831,138,1,14,null,'div',null,0 )\n${id}.addInnerText(${jsSingleQuoted(`<div id="${id}" aria-hidden="true"><p><span class="${id}Font1">${html}</span></p></div>`)})\n${id}.build()`;
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Beekeeping', 'a001index.html', ['a001index.html', 'page101.html', 'page102.html', 'page103.html']),
      'trivantis.js': '/* player */',
      'a001index.html': '<html><head><title>Trivantis Player</title><script src="trivantis.js"></script></head><body></body></html>',
      'page101.html': page('Hive basics', `${text('text11', 'A colony has one queen.')}\n${text('text12', 'Workers build the comb from wax.')}`),
      'page102.html': page('Smoke', `image7 = new ObjImage('image7','images/smoker.png','Smoker',0,0,10,10,1,4,'div',null)\n${text('text21', 'Smoke calms the bees before you open the hive.')}`),
      'page103.html': page('Quiz', `qu901 = new ObjInline('qu901',null,230,482,622,41,1,0)\ncombo902 = new ObjInline('combo902',null,230,420,291,44,1,0)\n${text('text31', 'How many queens live in a colony?')}\ntrivAlert('a1', 'Beekeeping', 'Correct! Exactly one queen.', fn);`),
    },
    forbidden: ['How many queens live in a colony', 'Correct! Exactly one queen'],
  };
}

/** iSpring HTML5 as published: `var presInfo = "<base64 of zlib JSON>"` with slide titles and text. */
export function ispringFixture(): FixturePackage {
  const info = { i: '{0000}', t: 'Beekeeping', s: [
    { t: 'Welcome to the apiary', s: 'data/slide1.js', x: 'Welcome to the apiary\r\nA short tour of the hives' },
    { t: 'Seasons', s: 'data/slide2.js', x: 'Seasons\r\nSpring: the colony grows\rSummer: honey flow' },
    { t: 'Video tour', s: 'data/slide3.js', x: '' },
  ] };
  const presInfo = deflateSync(Buffer.from(JSON.stringify(info), 'utf8')).toString('base64');
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Beekeeping', 'index.html', ['index.html']),
      'index.html': `<html><head><title>Beekeeping</title><script src="data/player.js"></script></head><body><script>var presInfo = "${presInfo}";</script></body></html>`,
      'data/player.js': '/* player */',
      'data/slide1.js': "(function(){var h=window['sl_x'];h&&h(0,'<div><span>W</span><span>e</span></div>');})();",
      'data/slide2.js': "(function(){var h=window['sl_x'];h&&h(1,'<div></div>');})();",
      'data/slide3.js': "(function(){var h=window['sl_x'];h&&h(2,'<div></div>');})();",
    },
    forbidden: [],
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * Videos inside packages (reader s4). Short scenario videos wrapped as SCORM:
 * one page that plays one file. `video` is the file's bytes (a placeholder
 * string in unit specs; a real lavfi-made mp4 in the e2e spec).
 * ──────────────────────────────────────────────────────────────────────── */

/** A sidecar caption file for the scenario video (WebVTT). */
export const SCENARIO_VTT = `WEBVTT

00:00:01.000 --> 00:00:05.000
A customer calls to say the delivery arrived damaged.

00:00:05.500 --> 00:00:11.000
First, apologise and log the complaint in the service desk.

00:00:12.000 --> 00:00:19.000
Then offer a replacement within two working days.
`;

/**
 * A "video package": one page, a few words of its own, a `<video>` playing
 * `media/scenario.mp4`. With `sidecar`, `media/scenario.vtt` sits beside it
 * (no `<track>`): the tutor reads the captions instead of transcribing.
 */
export function videoPackageFixture(opts: { sidecar?: boolean; video?: string | Buffer } = {}): { files: Record<string, string | Buffer>; forbidden: string[] } {
  const files: Record<string, string | Buffer> = {
    'imsmanifest.xml': scorm12Manifest('Handling a complaint', 'index.html', ['index.html', 'media/scenario.mp4', 'scormdriver/driver.js']),
    'index.html': '<!DOCTYPE html><html><head><title>Handling a complaint</title><script src="scormdriver/driver.js"></script></head>'
      + '<body><h1>Handling a complaint</h1><video id="v" controls poster="media/poster.png"><source src="media/scenario.mp4" type="video/mp4"></video>'
      + '<p>Watch the scenario.</p></body></html>',
    'scormdriver/driver.js': 'function LMSInitialize(){ return "true"; }',
    'media/scenario.mp4': opts.video ?? 'not really a video',
  };
  if (opts.sidecar) files['media/scenario.vtt'] = SCENARIO_VTT;
  return { files, forbidden: [] };
}

/**
 * A two-page course whose second page plays a clip through a JW Player-style
 * config in an inline script (no `<video>` element), with its English
 * subtitles named in the same config; and a third page whose player is set up
 * in a local script file.
 */
export function playerConfigFixture(): { files: Record<string, string | Buffer>; forbidden: string[] } {
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Forklift safety', 'pages/intro.html', ['pages/intro.html', 'pages/demo.html', 'pages/walkthrough.html']),
      'pages/intro.html': '<html><head><title>Intro</title></head><body><h1>Forklift safety</h1><p>Always check the forks and the horn before a shift starts. '
        + 'Keep loads low while driving and look in the direction of travel. '
        + 'Never carry a passenger on the forks or on the frame of the truck. '
        + 'Sound the horn at blind corners, doorways and wherever people walk near the racks. '
        + 'Park with the forks lowered flat to the floor, the controls in neutral and the brake set. '
        + 'Report a fault to your supervisor at once and tag the truck out of service until it is repaired. '
        + 'Wear the seat belt at all times, even for short moves across the loading bay. '
        + 'Check the load rating plate before lifting anything heavy or awkward.</p></body></html>',
      'pages/demo.html': '<html><head><title>Demo</title></head><body><h1>Pre-shift check</h1><div id="player"></div>'
        + '<script>jwplayer("player").setup({ "file": "..\\/media\\/check.mp4", "tracks": [{ "file": "../media/check_en.srt", "kind": "captions" }] });</script>'
        + '<p>Watch the demonstration.</p></body></html>',
      'pages/walkthrough.html': '<html><head><title>Walkthrough</title><script src="../js/jquery.min.js"></script><script src="../js/player-config.js"></script></head>'
        + '<body><h1>Loading bay walkthrough</h1><div class="player"></div></body></html>',
      'js/jquery.min.js': '/* "decoy.mp4" */',
      'js/player-config.js': 'var playerConfig = { sources: [{ src: "../media/bay.webm", type: "video/webm" }] };',
      'media/check.mp4': 'clip',
      'media/check_en.srt': '1\n00:00:01,000 --> 00:00:04,000\nCheck the forks for cracks.\n',
      'media/bay.webm': 'clip',
      'media/decoy.mp4': 'never named by a course page',
    },
    forbidden: [],
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * Script-data courses (reader s5). Custom / AI-generated players keep the
 * course as data in their own scripts and draw it in the browser; the page
 * says "Loading course…". Invented text in the shapes seen in production
 * (window.COURSE / window.VIDEOS / window.ASSESSMENT in content/*.js; inline
 * `const BRANCHES = {…}` in a one-file package).
 * ──────────────────────────────────────────────────────────────────────── */

/** A minimal valid PDF (Helvetica lines, one content stream per page), written by hand. */
export function tinyPdf(pages: string[][]): Buffer {
  const objs: string[] = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids: number[] = [];
  for (const lines of pages) {
    const esc = (t: string) => t.replace(/([\\()])/g, '\\$1');
    const content = lines.map((l, i) => `BT /F1 ${i === 0 ? 20 : 11} Tf 1 0 0 1 72 ${740 - i * 24} Tm (${esc(l)}) Tj ET`).join('\n');
    objs.push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
    const contentId = objs.length;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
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
  return Buffer.from(out, 'latin1');
}

const SD_COURSE = {
  title: 'Meeting Manners',
  resources: [
    { title: 'Agenda planner', file: 'resources/agenda-planner.pdf', desc: 'A one-page planner for writing a focused meeting agenda.' },
  ],
  modules: [
    {
      id: 'm1', title: 'Before the meeting',
      screens: [
        { id: 's1', type: 'video', phase: 'intro', title: 'Welcome to Meeting Manners', video: 'welcome', visual: 'hero-teal', lead: 'Good meetings start long before anyone joins the call.' },
        { id: 's2', type: 'reveal', phase: 'learn', title: 'Three things every invite needs', instructions: 'Tap each card to reveal it.',
          items: [
            { label: 'Purpose', title: 'Say why you are meeting', body: 'Write one sentence that names the decision or outcome the meeting exists for.', example: 'Agree the launch date for the spring catalogue.', icon: 'target' },
            { label: 'People', title: 'Invite only who is needed', body: 'Each person should either decide, advise or do the follow-up work.', example: 'Leave the wider team off and send them the notes instead.', icon: 'people' },
            { label: 'Prep', title: 'Share the reading early', body: 'Attach documents at least a day before so everyone arrives ready to talk.', icon: 'doc' },
          ] },
        { id: 's3', type: 'sort', phase: 'practice', title: 'Needed or not?', instructions: 'Sort each attendee into the right bucket.',
          buckets: ['Must attend', 'Send notes'],
          items: [{ label: 'The budget owner', bucket: 0 }, { label: 'A curious colleague from another floor', bucket: 1 }] },
      ],
    },
    {
      id: 'm2', title: 'Running the meeting', intro: 'Keep time, keep notes and keep everyone included.',
      objectives: ['Open with the purpose and the finish time', 'Give quieter people a turn to speak'],
      screens: [
        { id: 's4', type: 'mcq', phase: 'practice', title: 'Late starters', q: 'Two people are five minutes late. What do you do?',
          options: [{ t: 'Wait for everyone, however long it takes', correct: false, fb: 'Waiting punishes the people who came on time.' },
            { t: 'Start on time and recap briefly when they join', correct: true, fb: 'Spot on: starting on time respects punctual colleagues.' }] },
        { id: 's5', type: 'scenario', phase: 'practice', title: 'The talker', scenario: 'One colleague has spoken for ten minutes and others look restless.',
          choices: [{ t: 'Let them finish no matter what', s: 0, fb: 'Silence lets one voice crowd out the rest.' }, { t: 'Thank them and invite another view', s: 2, fb: 'Exactly the balanced chair move.' }] },
        { id: 's6', type: 'takeaways', phase: 'wrap', title: 'Key takeaways', video: 'recap',
          items: [{ t: 'Every meeting needs one written purpose.' }, { t: 'Start and finish on time, every time.' }, { t: 'Send short notes with owners and dates within a day.' }] },
        { id: 's7', type: 'assessment', title: 'Final assessment', lead: 'Answer 3 questions to finish the course.' },
        { id: 's8', type: 'completion', title: 'Well done', lead: 'You have finished Meeting Manners. Use the agenda planner for your next meeting.' },
      ],
    },
  ],
};

const SD_VIDEOS = {
  welcome: {
    title: 'Why meetings go wrong',
    scenes: [
      { layout: 'title', title: 'Why meetings go wrong', sub: 'And how to fix them', visual: 'clock-spin', anim: 'fade-up',
        say: ['Most of us spend hours each week in meetings that could have been an email.', 'This course shows how to make every meeting earn its place.'] },
      { layout: 'list', title: 'Three common traps', items: [{ t: 'No clear purpose' }, { t: 'Too many people' }, { t: 'No written follow-up' }],
        say: ['There are three traps to watch for: no clear purpose, too many people, and no written follow-up.', 'Fix those and most meetings get shorter overnight.'] },
    ],
  },
  recap: {
    title: 'Meeting habits recap',
    scenes: [{ layout: 'list', title: 'Habits to keep', say: ['Write the purpose, invite only who is needed, and send the notes the same day.'] }],
  },
};

const SD_ASSESSMENT = {
  passMark: 80,
  levels: [{
    title: 'Level 1',
    questions: [
      { type: 'mcq', q: 'What should every meeting invite state?', options: ['The catering order', 'The purpose of the meeting'], correct: 1, fb: 'The purpose tells people why they are there.' },
      { type: 'mcq', q: 'When should meeting notes go out?', options: ['Within one day', 'At the next meeting'], correct: 0, fb: 'Notes lose value quickly.' },
      { type: 'tf', q: 'A quiet participant should be left alone.', options: ['True', 'False'], correct: 1, fb: 'Invite them in kindly.' },
    ],
  }],
};

const WELCOME_VTT = `WEBVTT

00:00:00.000 --> 00:00:06.000
Most of us spend hours each week in meetings that could have been an email.

00:00:06.000 --> 00:00:12.000
This course shows how to make every meeting earn its place.

00:00:50.000 --> 00:00:58.000
There are three traps to watch for: no clear purpose, too many people, and no written follow-up.

00:00:58.000 --> 00:01:04.000
Fix those and most meetings get shorter overnight.
`;

const EXTRA_VTT = `WEBVTT

00:00:00.000 --> 00:00:05.000
A short bonus clip about choosing a meeting room with good sound.
`;

/**
 * A SCORM 1.2 package shaped like the production "script data" course: a 1 KB
 * loader page, content/course.js (window.COURSE), content/videos.js
 * (window.VIDEOS, narration in say[]), content/assessment.js
 * (window.ASSESSMENT), captions, a PDF guide, a design document and engine
 * code that must never be read. The answers of the quiz and of practice
 * screens, the design document and the engine strings are forbidden.
 */
export function scriptDataFixture(): { files: Record<string, string | Buffer>; forbidden: string[] } {
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Meeting Manners', 'index.html', ['index.html']),
      'index.html': '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Meeting Manners</title>'
        + '<link rel="stylesheet" href="engine/player.css"></head><body><div id="app"><p class="loading">Loading course…</p></div>'
        + '<script src="content/course.js"></script><script src="content/videos.js"></script><script src="content/assessment.js"></script>'
        + '<script src="engine/scorm.js"></script><script src="engine/player.js"></script></body></html>',
      'content/course.js': `/* Course data */\nwindow.COURSE = ${JSON.stringify(SD_COURSE, null, 2).replace(/"(\w+)":/g, '$1:')};\n`,
      'content/videos.js': `window.VIDEOS = ${JSON.stringify(SD_VIDEOS)}`,
      'content/assessment.js': `window.ASSESSMENT = ${JSON.stringify(SD_ASSESSMENT)};`,
      'engine/player.js': 'window.ENGINE_STRINGS = { retry: "Engine retry banner text that is never course content at all here" };\nfunction render(c){ return "<div>" + c.title + "</div>"; }',
      'engine/scorm.js': 'var API = null; function LMSInitialize(){ return "true"; }',
      'engine/player.css': 'body{margin:0}',
      'captions/welcome.vtt': WELCOME_VTT,
      'captions/bonus-room-tips.vtt': EXTRA_VTT,
      'resources/agenda-planner.pdf': tinyPdf([['Agenda planner', 'List the decision you need before you list the topics.', 'Give every topic an owner and a number of minutes.'],
        ['Timing', 'Leave five minutes at the end to agree actions and owners.']]),
      'docs/Course-Design-Document.md': '# Design notes\nInternal designer rationale: the learner persona is a stressed project lead.',
    },
    forbidden: [
      'Start on time and recap briefly', 'Wait for everyone, however long', 'Spot on', 'Waiting punishes',
      'Let them finish no matter what', 'Thank them and invite another view', 'balanced chair move', 'Silence lets one voice',
      'A curious colleague from another floor', 'The budget owner', 'Must attend',
      'What should every meeting invite state', 'The catering order', 'Notes lose value quickly', 'Invite them in kindly',
      'A quiet participant should be left alone', 'designer rationale', 'Engine retry banner', 'hero-teal', 'clock-spin', 'fade-up',
      'Loading course',
    ],
  };
}

/**
 * A one-file package: imsmanifest.xml + index.html. The page shows a heading
 * and two words; the teaching lives in inline-script literals (branching
 * outcomes, a stepper) beside an ungraded "What would you do?" check whose
 * right/wrong flags and feedback must not be read. It also opens a website
 * from a button (not a launcher: the course is inside).
 */
export function inlineScriptFixture(): { files: Record<string, string | Buffer>; forbidden: string[] } {
  const script = `
    const BRANCHES = {
      A: { tag: "If Ravi says nothing", text: "Staying silent felt easier, but the expense claim was paid twice and the audit found it three months later." },
      B: { tag: "If Ravi raises it", text: "Raising it the same day meant finance fixed the claim in an hour and thanked him for the catch." },
    };
    const STEPS = [
      { title: "Channels", body: "Report a concern to your manager, to the ethics inbox or through the anonymous hotline." },
      { title: "Filing window", body: "Concerns should be logged within five working days so evidence is still fresh." },
    ];
    const CHECK = { q: "Ravi spots a duplicate claim. What would you do?",
      choices: [ { label: "Ignore it because finance will notice", right: false, feedback: "Hoping someone else notices rarely works." },
                 { label: "Tell finance the same day", right: true, feedback: "Correct, early reporting keeps the fix small." } ] };
    function show(k){ document.getElementById('out').innerHTML = '<p>' + BRANCHES[k].text + '</p>'; }
    document.getElementById('more').onclick = function(){ window.open("https://example.com/ethics"); };
  `;
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Speaking up', 'index.html', ['index.html']),
      'index.html': `<!DOCTYPE html><html><head><title>Speaking up</title></head><body><h1>Speaking up</h1><p>Choose a path.</p>`
        + `<div id="out"></div><button id="more">More</button><script>${script}</script></body></html>`,
    },
    forbidden: ['Ignore it because finance', 'Tell finance the same day', 'Hoping someone else notices', 'early reporting keeps the fix small'],
  };
}

/**
 * A page whose inline data keeps its cards as HTML strings with inline base64
 * pictures (the "260 KB index.html" seen in production).
 */
export function blobPageFixture(): { files: Record<string, string | Buffer>; forbidden: string[] } {
  const blob = 'iVBORw0KGgo'.padEnd(120_000, 'AbCdEf0123+/');
  const cards = Array.from({ length: 3 }, (_, i) =>
    `{ title: "Card ${i + 1}", html: '<div class="card"><img src="data:image/jpeg;base64,${blob}" alt="Desk ${i + 1}"><p>Keep shared desks clear at the end of each day, card ${i + 1}.</p></div>' }`);
  return {
    files: {
      'imsmanifest.xml': scorm12Manifest('Shared desks', 'index.html', ['index.html']),
      'index.html': `<html><head><title>Shared desks</title></head><body><h1>Shared desks</h1><script>const CARDS = [${cards.join(',')}];</script></body></html>`,
    },
    forbidden: ['data:image', 'iVBORw0KGgo', 'AbCdEf0123'],
  };
}
