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

  it('clips long titles', () => {
    expect(citationLabel('article', { section_title: 'x'.repeat(80) }).length).toBeLessThanOrEqual('Section: '.length + 40);
  });

  it('asset refs and token estimate', () => {
    expect(assetRef.lessonBody(12)).toBe('lesson:12:body');
    expect(assetRef.resource(5)).toBe('resource:5');
    expect(approxTokens('abcd'.repeat(10))).toBe(10);
  });
});
