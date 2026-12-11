import {
  completionBlocker,
  completionMethodsFor,
  defaultCompletionMethod,
  effectiveCompletionMethod,
  resolveCompletionSettings,
  type CompletionFacts,
} from './lesson-completion';

const facts = (over: Partial<CompletionFacts>): CompletionFacts => ({
  contentType: 'video', method: null, threshold: null, videoDurationSeconds: 100,
  watchedSeconds: 0, minutesSinceFirstOpen: null, ...over,
});

describe('lesson completion methods', () => {
  it('defaults keep today: package for SCORM, opened for everything else', () => {
    expect(defaultCompletionMethod('scorm')).toBe('package_reported');
    expect(defaultCompletionMethod('video')).toBe('opened');
    expect(defaultCompletionMethod('text')).toBe('opened');
    expect(effectiveCompletionMethod('pdf', null)).toBe('opened');
    expect(effectiveCompletionMethod('video', 'viewed_percent')).toBe('viewed_percent');
  });

  it('offers viewed_percent for video only and package_reported for packages only', () => {
    expect(completionMethodsFor('video')).toContain('viewed_percent');
    expect(completionMethodsFor('pdf')).not.toContain('viewed_percent');
    expect(completionMethodsFor('scorm')).toEqual(['package_reported']);
    expect(completionMethodsFor('text')).not.toContain('package_reported');
  });

  it('validates method and threshold together', () => {
    expect(resolveCompletionSettings('video', null, 50)).toEqual({ method: null, threshold: null });
    expect(resolveCompletionSettings('video', 'viewed_percent', 90)).toEqual({ method: 'viewed_percent', threshold: 90 });
    expect(resolveCompletionSettings('pdf', 'opened', 90)).toEqual({ method: 'opened', threshold: null });
    expect(() => resolveCompletionSettings('pdf', 'viewed_percent', 90)).toThrow(/must be one of/);
    expect(() => resolveCompletionSettings('video', 'viewed_percent', null)).toThrow(/threshold/);
    expect(() => resolveCompletionSettings('video', 'viewed_percent', 101)).toThrow(/threshold/);
    expect(() => resolveCompletionSettings('text', 'time_spent', 0)).toThrow(/threshold/);
    expect(() => resolveCompletionSettings('scorm', 'opened', null)).toThrow(/package_reported/);
  });

  it('blocks a 90% video until 90% is watched', () => {
    const f = facts({ method: 'viewed_percent', threshold: 90 });
    expect(completionBlocker({ ...f, watchedSeconds: 89 })).toMatch(/90%/);
    expect(completionBlocker({ ...f, watchedSeconds: 90 })).toBeNull();
    // Unmeasurable (linked) video: accepted, as opened.
    expect(completionBlocker({ ...f, videoDurationSeconds: null })).toBeNull();
  });

  it('time_spent uses watch time for video and time since first open otherwise', () => {
    expect(completionBlocker(facts({ method: 'time_spent', threshold: 2, watchedSeconds: 119 }))).toMatch(/2 minutes/);
    expect(completionBlocker(facts({ method: 'time_spent', threshold: 2, watchedSeconds: 120 }))).toBeNull();
    const doc = facts({ contentType: 'pdf', method: 'time_spent', threshold: 1 });
    expect(completionBlocker({ ...doc, minutesSinceFirstOpen: null })).toMatch(/1 minute /);
    expect(completionBlocker({ ...doc, minutesSinceFirstOpen: 1.5 })).toBeNull();
  });

  it('null, opened and manual never block; package_reported always does', () => {
    expect(completionBlocker(facts({ contentType: 'scorm', method: null }))).toBeNull();
    expect(completionBlocker(facts({ method: 'opened' }))).toBeNull();
    expect(completionBlocker(facts({ method: 'manual' }))).toBeNull();
    expect(completionBlocker(facts({ contentType: 'scorm', method: 'package_reported' }))).toMatch(/package/);
  });
});
