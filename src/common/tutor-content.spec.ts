import { approxTokens, assetRef, citationLabel, clockLabel } from './tutor-content';

describe('tutor content vocabulary', () => {
  it('formats clock labels', () => {
    expect(clockLabel(0)).toBe('00:00');
    expect(clockLabel(255)).toBe('04:15');
    expect(clockLabel(3725.9)).toBe('1:02:05');
    expect(clockLabel(-3)).toBe('00:00');
  });

  it('builds one label per content type from the stored locator', () => {
    expect(citationLabel('video', { start_seconds: 255, end_seconds: 318 })).toBe('04:15');
    expect(citationLabel('pdf', { page_number: 4 })).toBe('Page 4');
    expect(citationLabel('slides', { slide_number: 3 })).toBe('Slide 3');
    expect(citationLabel('scorm', { sco_id: 'I1', slide_title: 'Escalation steps' })).toBe('Escalation steps');
    expect(citationLabel('article', { heading_anchor_id: 'sec-2-core', section_title: 'Core concepts' })).toBe('Section: Core concepts');
    expect(citationLabel('article', { heading_anchor_id: null })).toBe('Article');
    expect(citationLabel('image', { asset_id: 'resource:8', image_caption: 'Escalation flow' })).toBe('Image: Escalation flow');
    expect(citationLabel('pdf', { page_number: '4' })).toBe('Document');
    expect(citationLabel('weird', {})).toBe('Lesson');
  });

  it('names the place inside a SCORM package without pretending to jump', () => {
    const at = (unit_kind: string, unit_index: number, unit_title: string | null) =>
      citationLabel('scorm', { package_id: 9, sco_id: 'ITEM-1', sco_title: 'Course', unit_kind, unit_index, unit_title, tool: 'storyline' });
    expect(at('slide', 7, 'Escalation steps')).toBe('Slide 7: Escalation steps');
    expect(at('page', 4, 'Scoring')).toBe('Page 4: Scoring');
    expect(at('lesson', 3, 'Data privacy')).toBe('Lesson 3: Data privacy');
    expect(at('au', 2, null)).toBe('Part 2');
    expect(at('slide', 1, 'y'.repeat(80)).length).toBeLessThanOrEqual('Slide 1: '.length + 40);
    // A video inside the unit: the time and the unit it plays in.
    const video = (unit_title: string | null, media_start_seconds: number) => citationLabel('scorm', {
      package_id: 9, sco_id: 'ITEM-1', sco_title: 'Course', unit_kind: 'page', unit_index: 1, unit_title, tool: 'video',
      media_start_seconds, media_end_seconds: media_start_seconds + 60,
    });
    expect(video('Handling a complaint', 84)).toBe('Video at 01:24 in Handling a complaint');
    expect(video(null, 3725)).toBe('Video at 1:02:05 in Page 1');
    expect(video('z'.repeat(80), 0).length).toBeLessThanOrEqual('Video at 00:00 in '.length + 40);
    // A script-data course: modules, screens, video scripts and guides (a guide's page).
    expect(at('module', 2, 'Meetings that work')).toBe('Module 2: Meetings that work');
    expect(at('screen', 12, 'Replying to all')).toBe('Screen 12: Replying to all');
    expect(at('video', 1, 'Welcome')).toBe('Video 1: Welcome');
    expect(citationLabel('scorm', { package_id: 9, sco_id: 'I', sco_title: null, unit_kind: 'guide', unit_index: 2, unit_title: 'Email checklist', tool: 'script-data', page_number: 3 }))
      .toBe('Guide 2: Email checklist, page 3');
    expect(citationLabel('scorm', { package_id: 9, sco_id: 'I', sco_title: null, unit_kind: 'guide', unit_index: 2, unit_title: 'Email checklist', tool: 'script-data' }))
      .toBe('Guide 2: Email checklist');
    // An unknown kind falls back to the older slide shape.
    expect(at('scene', 1, 'Intro')).toBe('Course module');
  });

  it('clips long titles', () => {
    expect(citationLabel('article', { section_title: 'x'.repeat(80) }).length).toBeLessThanOrEqual('Section: '.length + 40);
  });

  it('asset refs and token estimate', () => {
    expect(assetRef.lessonBody(12)).toBe('lesson:12:body');
    expect(assetRef.resource(5)).toBe('resource:5');
    expect(approxTokens('abcd'.repeat(10))).toBe(10);
  });
});
