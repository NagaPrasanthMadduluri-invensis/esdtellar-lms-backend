import { handBuiltFixture } from '../../../../../test/fixtures/scorm-packages';
import { parseCmi5, parseImsManifest, parseTincan, parseXml } from './manifest';

describe('package manifests', () => {
  it('imsmanifest: default organization, items in order, xml:base, dependencies, mastery', () => {
    const m = parseImsManifest(handBuiltFixture().files['imsmanifest.xml']);
    expect(m.title).toBe('Golf explained');
    expect(m.scos.map((s) => [s.scoId, s.title, s.href, s.masteryScore])).toEqual([
      ['basics_item', 'Golf basics', 'basics/index.html', null],
      ['scoring_item', 'Scoring', 'scoring/scoring.html', null],
      ['assessment_item', 'Golf final check', 'assessment/assess.html', 0.7],
    ]);
    expect(m.scos[0].files).toEqual(['basics/index.html', 'basics/clubs.html', 'basics/questions.js', 'shared/style.css', 'shared/api.js']);
    expect(m.scos[1].files).toEqual(['scoring/scoring.html', 'scoring/quiz.html', 'scoring/handicap.html']);
  });

  it('imsmanifest: the default organization wins; 1.2 masteryscore; remote href; no organization falls back to SCO resources', () => {
    const xml = `<manifest><organizations default="B">
      <organization identifier="A"><title>Wrong</title><item identifier="a1" identifierref="r1"><title>Nope</title></item></organization>
      <organization identifier="B"><title>Right</title>
        <item identifier="folder"><title>Folder</title>
          <item identifier="b1" identifierref="r1"><title>Inside</title><adlcp:masteryscore>75</adlcp:masteryscore></item>
        </item>
        <item identifier="b2" identifierref="r2"><title>Remote</title></item>
      </organization></organizations>
      <resources><resource identifier="r1" adlcp:scormType="sco" href="./a/index.html?x=1#top"><file href="a/index.html"/></resource>
      <resource identifier="r2" adlcp:scormtype="sco" href="https://cdn.example.test/x.html"/></resources></manifest>`;
    const m = parseImsManifest(xml);
    expect(m.title).toBe('Right');
    expect(m.scos.map((s) => [s.scoId, s.href, s.remote, s.masteryScore])).toEqual([
      ['b1', 'a/index.html', false, 75],
      ['b2', 'https://cdn.example.test/x.html', true, null],
    ]);
    const bare = parseImsManifest('<manifest><resources><resource identifier="r" scormtype="sco" href="go.html"/><resource identifier="s" scormtype="asset" href="x.css"/></resources></manifest>');
    expect(bare.scos.map((s) => s.href)).toEqual(['go.html']);
    expect(parseImsManifest('not xml at all <<<').scos).toEqual([]);
  });

  it('refuses DOCTYPE entity tricks', () => {
    const xml = '<!DOCTYPE m [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><manifest><organizations><organization><title>&b;</title></organization></organizations></manifest>';
    expect(parseImsManifest(xml).title ?? '').not.toContain('aaaa');
    expect(parseXml('<a>ok</a>')?.name).toBe('a');
  });

  it('cmi5: AUs inside blocks, in order; remote URLs flagged', () => {
    const m = parseCmi5(`<courseStructure><course id="c"><title><langstring lang="fr">Cours</langstring><langstring lang="en-US">Course</langstring></title></course>
      <au id="au1" masteryScore="0.8"><title><langstring>One</langstring></title><url>one/index.html</url></au>
      <block id="b"><au id="au2"><title><langstring>Two</langstring></title><url>https://x.test/two</url></au></block></courseStructure>`);
    expect(m.title).toBe('Course');
    expect(m.scos.map((s) => [s.scoId, s.title, s.href, s.remote, s.masteryScore])).toEqual([
      ['au1', 'One', 'one/index.html', false, 0.8],
      ['au2', 'Two', 'https://x.test/two', true, null],
    ]);
  });

  it('tincan: only activities with a launch', () => {
    const m = parseTincan(`<tincan><activities>
      <activity id="c"><name>Course</name><launch lang="en">story.html</launch></activity>
      <activity id="q" type="http://adlnet.gov/expapi/activities/cmi.interaction"><name>Q</name><correctResponsePatterns><correctResponsePattern>x</correctResponsePattern></correctResponsePatterns></activity>
    </activities></tincan>`);
    expect(m.scos.map((s) => [s.scoId, s.href])).toEqual([['c', 'story.html']]);
  });
});
