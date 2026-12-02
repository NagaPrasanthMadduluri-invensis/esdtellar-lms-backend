import {
  cmi5LaunchData,
  cmi5LaunchQuery,
  CMI5_PROGRESS_EXT,
  CMI5_VERBS,
  detectStandard,
  ManifestError,
  parseCmi5Manifest,
  parseTincanManifest,
  resultOf,
  statementToCmi,
  tincanLaunchQuery,
  withQuery,
} from './xapi-package';
import { XAPI_VERBS } from './xapi';

const TINCAN = `<?xml version="1.0" encoding="utf-8"?>
<tincan xmlns="http://projecttincan.com/tincan.xsd">
  <activities>
    <activity id="http://example.com/obj/quiz-1" type="http://adlnet.gov/expapi/activities/assessment">
      <name>Quiz</name>
    </activity>
    <activity id="http://example.com/course/data-storytelling" type="http://adlnet.gov/expapi/activities/course">
      <name><langstring lang="en-US">Data Storytelling &amp; Charts</langstring></name>
      <launch lang="en-us">story_html5.html</launch>
    </activity>
  </activities>
</tincan>`;

const CMI5 = `<?xml version="1.0" encoding="utf-8"?>
<courseStructure xmlns="https://w3id.org/xapi/profiles/cmi5/v1/CourseStructure.xsd">
  <course id="https://example.com/course/safety">
    <title><langstring lang="en-US">Workplace Safety</langstring></title>
  </course>
  <au id="https://example.com/au/safety-1" moveOn="CompletedAndPassed" masteryScore="0.8" launchMethod="AnyWindow">
    <title><langstring lang="en-US">Safety basics</langstring></title>
    <url>index.html</url>
  </au>
</courseStructure>`;

describe('detectStandard', () => {
  it('reads the root manifest, with SCORM winning over xAPI', () => {
    expect(detectStandard(['tincan.xml', 'index.html'])).toEqual({ standard: 'tincan', manifest: 'tincan.xml' });
    expect(detectStandard(['CMI5.XML'])).toEqual({ standard: 'cmi5', manifest: 'CMI5.XML' });
    expect(detectStandard(['imsmanifest.xml', 'tincan.xml'])?.standard).toBe('scorm');
    expect(detectStandard(['index.html'])).toBeNull();
  });
});

describe('parseTincanManifest', () => {
  it('takes the activity that has a launch, with its id, name and entry file', () => {
    expect(parseTincanManifest(TINCAN)).toEqual({
      standard: 'tincan',
      title: 'Data Storytelling & Charts',
      activityId: 'http://example.com/course/data-storytelling',
      entryPoint: 'story_html5.html',
      moveOn: null,
      masteryScore: null,
    });
  });
  it('refuses a manifest with nothing to launch', () => {
    expect(() => parseTincanManifest('<tincan><activities><activity id="x"></activity></activities></tincan>')).toThrow(ManifestError);
  });
});

describe('parseCmi5Manifest', () => {
  it('takes the first AU, its url, moveOn and mastery score, and the course title', () => {
    expect(parseCmi5Manifest(CMI5)).toEqual({
      standard: 'cmi5',
      title: 'Workplace Safety',
      activityId: 'https://example.com/au/safety-1',
      entryPoint: 'index.html',
      moveOn: 'CompletedAndPassed',
      masteryScore: 0.8,
    });
  });
  it('refuses an AU hosted outside the package, and a structure with no AU', () => {
    expect(() => parseCmi5Manifest(CMI5.replace('<url>index.html</url>', '<url>https://elsewhere.com/au</url>'))).toThrow(/hosted elsewhere/);
    expect(() => parseCmi5Manifest('<courseStructure></courseStructure>')).toThrow(ManifestError);
  });
});

describe('launch parameters', () => {
  const base = { endpoint: 'https://api.x.com/api/xapi/', auth: 'Basic abc', registration: 'r-1', activityId: 'http://a/1', email: 'a@x.com', name: 'Aarav M' };
  it('Tin Can: endpoint, auth, actor with mbox, registration and activity_id', () => {
    const q = new URLSearchParams(tincanLaunchQuery(base));
    expect(q.get('endpoint')).toBe(base.endpoint);
    expect(q.get('auth')).toBe('Basic abc');
    expect(JSON.parse(q.get('actor')!)).toEqual({ objectType: 'Agent', name: 'Aarav M', mbox: 'mailto:a@x.com' });
    expect(q.get('registration')).toBe('r-1');
    expect(q.get('activity_id')).toBe('http://a/1');
  });
  it('cmi5: fetch URL instead of auth, and an account actor', () => {
    const q = new URLSearchParams(cmi5LaunchQuery({ ...base, fetchUrl: 'https://api.x.com/api/xapi/cmi5/fetch?l=1&t=z', homePage: 'https://api.x.com', accountName: 'u5' }));
    expect(q.get('auth')).toBeNull();
    expect(q.get('fetch')).toContain('cmi5/fetch');
    expect(JSON.parse(q.get('actor')!).account).toEqual({ homePage: 'https://api.x.com', name: 'u5' });
    expect(q.get('activityId')).toBe('http://a/1');
  });
  it('keeps a query the entry file already has', () => {
    expect(withQuery('index.html?lang=en', 'a=1')).toBe('index.html?lang=en&a=1');
    expect(withQuery('index.html', 'a=1')).toBe('index.html?a=1');
  });
  it('cmi5 LaunchData carries moveOn, mastery and the session', () => {
    const d = cmi5LaunchData({ registration: 'r-1', returnUrl: '/my-courses', moveOn: 'Passed', masteryScore: 0.8 });
    expect(d).toMatchObject({ launchMode: 'Normal', moveOn: 'Passed', masteryScore: 0.8, returnURL: '/my-courses' });
  });
});

describe('statementToCmi (scored exactly like a SCORM 2004 commit)', () => {
  const r = (verbId: string, extra: Partial<{ score: number | null; passed: boolean | null; durationIso: string | null; progress: number | null }> = {}) =>
    ({ verbId, score: null, passed: null, durationIso: null, progress: null, ...extra });

  it('passed is completed and passed, with score and time', () => {
    expect(statementToCmi(r(XAPI_VERBS.passed, { score: 92, durationIso: 'PT20M' }), null, 'reg')).toEqual({
      completion_status: 'completed', success_status: 'passed', score: { raw: 92, max: 100 }, total_time: 'PT20M', xapi: { verb: XAPI_VERBS.passed, registration: 'reg' },
    });
  });
  it('completed takes success from the result, else keeps what was recorded', () => {
    expect(statementToCmi(r(XAPI_VERBS.completed, { passed: false }), null, null)?.success_status).toBe('failed');
    expect(statementToCmi(r(XAPI_VERBS.completed), { completion: 'incomplete', success: 'passed' }, null)?.success_status).toBe('passed');
    expect(statementToCmi(r(CMI5_VERBS.satisfied), null, null)?.completion_status).toBe('completed');
  });
  it('failed records a failure (unlocks, never credits) but never undoes a pass', () => {
    expect(statementToCmi(r(XAPI_VERBS.failed, { score: 40 }), null, null)).toMatchObject({ completion_status: 'incomplete', success_status: 'failed' });
    expect(statementToCmi(r(XAPI_VERBS.failed), { completion: 'completed', success: 'passed' }, null)).toBeNull();
  });
  it('progressed sets progress, and never regresses a finished lesson', () => {
    expect(statementToCmi(r(XAPI_VERBS.progressed, { progress: 0.4 }), null, null)).toMatchObject({ completion_status: 'incomplete', progress_measure: 0.4 });
    expect(statementToCmi(r(XAPI_VERBS.progressed, { progress: 0.4 }), { completion: 'completed', success: 'unknown' }, null)).toBeNull();
    expect(statementToCmi(r(XAPI_VERBS.progressed), null, null)).toBeNull();
  });
  it('verbs that change nothing are ignored', () => {
    expect(statementToCmi(r(CMI5_VERBS.launched), null, null)).toBeNull();
    expect(statementToCmi(r(CMI5_VERBS.terminated), null, null)).toBeNull();
  });
  it('reads the cmi5 progress extension and the duration from a statement', () => {
    const res = resultOf({ result: { duration: 'PT5M', extensions: { [CMI5_PROGRESS_EXT]: 60 } } }, XAPI_VERBS.progressed, null, null);
    expect(res).toEqual({ verbId: XAPI_VERBS.progressed, score: null, passed: null, durationIso: 'PT5M', progress: 0.6 });
  });
});
