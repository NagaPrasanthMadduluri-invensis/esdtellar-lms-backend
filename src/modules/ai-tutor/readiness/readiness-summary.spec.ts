import { readableAmount } from './tutor-readiness.service';
import { mediaCounts, readinessSummary, sourceLabel, type ReadinessSourceFacts } from './readiness-summary';

const src = (over: Partial<ReadinessSourceFacts>): ReadinessSourceFacts => ({
  assetRef: 'lesson:1:body', contentType: 'article', status: 'ready', chunkCount: 3,
  quarantinedBlocks: 0, suspiciousBlocks: 0, pages: 0, sections: 0, seconds: 0, ...over,
});

describe('tutor readiness wording', () => {
  it('labels each source plainly', () => {
    expect(sourceLabel(src({}))).toBe('Lesson text');
    expect(sourceLabel(src({ assetRef: 'lesson:1:captions', contentType: 'video' }))).toBe('Captions');
    expect(sourceLabel(src({ assetRef: 'lesson:1:document', contentType: 'pdf', documentName: 'handbook.pdf' }))).toBe('PDF: handbook.pdf');
    expect(sourceLabel(src({ assetRef: 'resource:4', contentType: 'slides', fileName: 'deck.pptx' }))).toBe('Slides: deck.pptx');
    expect(sourceLabel(src({ assetRef: 'course_resource:4', contentType: 'document', resourceSource: 'link', resourceTitle: 'Vendor site' }))).toBe('Link: Vendor site');
    expect(sourceLabel(src({ assetRef: 'lesson:1:link', contentType: 'video' }))).toBe('Web link');
  });

  it('says what can be read and what was left out', () => {
    expect(readinessSummary([
      src({ contentType: 'pdf', assetRef: 'lesson:1:document', pages: 12, quarantinedBlocks: 2 }),
    ])).toBe('The tutor can read 12 pages · 2 left out (answer key)');
    expect(readinessSummary([
      src({ sections: 3 }),
      src({ assetRef: 'lesson:1:captions', contentType: 'video', seconds: 301 }),
      src({ assetRef: 'resource:2', status: 'unsupported', chunkCount: 0 }),
      src({ assetRef: 'resource:3', status: 'queued', chunkCount: 0 }),
      src({ assetRef: 'resource:4', status: 'partial', pages: 2, contentType: 'pdf', suspiciousBlocks: 1 }),
    ])).toBe(
      "The tutor can read 2 pages, 3 sections and 6 minutes of captions · still reading 1 item · 1 item it can't read yet · 1 item read in part · 1 passage flagged as possible instructions to an AI",
    );
  });

  it('a video read from its own speech and screen counts minutes of video, not captions', () => {
    expect(sourceLabel(src({ assetRef: 'lesson:1:video', contentType: 'video' }))).toBe('Video (speech and screen)');
    expect(sourceLabel(src({ assetRef: 'resource:9', contentType: 'audio', fileName: 'talk.mp3' }))).toBe('Audio: talk.mp3');
    expect(readinessSummary([
      src({ assetRef: 'lesson:1:video', contentType: 'video', seconds: 610, quarantinedBlocks: 1 }),
      src({ assetRef: 'resource:9', contentType: 'audio', seconds: 50 }),
    ])).toBe('The tutor can read 12 minutes of video · 1 left out (answer key)');
  });

  it('counts what a SCORM package gave in its own units, and quiz questions left out', () => {
    expect(sourceLabel(src({ assetRef: 'lesson:1:scorm', contentType: 'scorm' }))).toBe('SCORM package');
    expect(readinessSummary([
      src({ assetRef: 'lesson:1:scorm', contentType: 'scorm', status: 'partial', units: 24, unitKind: 'slide', quarantinedBlocks: 10 }),
    ])).toBe('The tutor can read 24 slides · 10 left out (quiz) · 1 item read in part');
    expect(readinessSummary([
      src({ assetRef: 'lesson:1:scorm', contentType: 'scorm', units: 3, unitKind: 'page' }),
      src({ assetRef: 'resource:2', contentType: 'pdf', pages: 2, quarantinedBlocks: 1 }),
    ])).toBe('The tutor can read 5 pages · 1 left out (answer key)');
    expect(readableAmount({ pages: 0, seconds: 0, sections: 0, chunkCount: 9, units: 6, unitKind: 'lesson' })).toEqual({ readable_count: 6, readable_unit: 'lessons' });
    expect(readableAmount({ pages: 0, seconds: 0, sections: 0, chunkCount: 9, units: 1, unitKind: 'au' })).toEqual({ readable_count: 1, readable_unit: 'part' });
  });

  it('nothing readable / nothing read yet', () => {
    expect(readinessSummary([])).toBe("The tutor hasn't read this lesson yet.");
    expect(readinessSummary([src({ status: 'unsupported', chunkCount: 0 }), src({ status: 'failed', chunkCount: 0 })])).toBe(
      "The tutor can't read anything in this lesson yet · 1 item it can't read yet · 1 item failed",
    );
    expect(readinessSummary([src({ status: 'skipped_too_large', chunkCount: 0 })], 'this course')).toBe(
      "The tutor can't read anything in this course yet · 1 file too large",
    );
  });
});

describe('readableAmount', () => {
  const f = (o: Partial<{ pages: number; seconds: number; sections: number; chunkCount: number }>) =>
    readableAmount({ pages: 0, seconds: 0, sections: 0, chunkCount: 0, ...o });
  it('counts in the unit an admin thinks in', () => {
    expect(f({ pages: 12, chunkCount: 30 })).toEqual({ readable_count: 12, readable_unit: 'pages' });
    expect(f({ seconds: 485 })).toEqual({ readable_count: 8, readable_unit: 'minutes' });
    expect(f({ seconds: 20 })).toEqual({ readable_count: 1, readable_unit: 'minute' });
    expect(f({ sections: 1 })).toEqual({ readable_count: 1, readable_unit: 'section' });
    expect(f({})).toEqual({ readable_count: null, readable_unit: null });
  });

  it('says what was read from pictures and narration, and what is still unread and why', () => {
    const facts = (vision: number, speech: number, unread: number, unreadWhy: 'off' | 'budget' | null) =>
      ({ vision, speech, unread, unreadWhy, retry: unreadWhy, pending: false });
    expect(readinessSummary([
      src({ assetRef: 'lesson:1:document', contentType: 'image', pictures: 1, chunkCount: 1, readFacts: facts(1, 0, 0, null) }),
      src({ assetRef: 'lesson:2:scorm', contentType: 'scorm', units: 4, unitKind: 'slide', readFacts: facts(2, 3, 1, 'budget') }),
      src({ assetRef: 'lesson:3:document', contentType: 'pdf', pages: 5, status: 'partial', readFacts: facts(0, 0, 2, 'off') }),
    ])).toBe(
      'The tutor can read 4 slides, 5 pages and 1 picture · 1 item read in part · 3 read from pictures · 3 with narration transcribed · 3 pictures or recordings not read (monthly allowance used up, switched off)',
    );
    expect(mediaCounts(facts(2, 3, 1, 'budget'))).toEqual({ read_by_vision: 2, read_by_speech: 3, not_read: 1, not_read_reason: expect.stringMatching(/^Not read: .+\.$/) });
    expect(mediaCounts(null)).toEqual({ read_by_vision: 0, read_by_speech: 0, not_read: 0, not_read_reason: null });
    expect(readableAmount({ pages: 0, seconds: 0, sections: 0, chunkCount: 1, pictures: 1 })).toEqual({ readable_count: 1, readable_unit: 'picture' });
  });
});
