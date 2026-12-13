import { INGEST_VERSION, lessonIndexable, parseAssetRef, planLesson, planResource, REASONS, type LessonPlanRow, type ResourcePlanRow } from './asset-plan';
import { SCORM_READER_VERSION } from './scorm/scorm.types';
import { VISION_READER_VERSION } from './vision/vision.types';

const lesson = (over: Partial<LessonPlanRow> = {}): LessonPlanRow => ({
  id: 12, organizationId: 7, courseId: 3, moduleId: 4, title: 'L', contentType: 'text', contentUrl: null,
  videoKey: null, captionKey: null, documentKey: null, documentName: null, documentMime: null,
  bodyMd5: 'abc', isActive: 1, scormPackageId: null, ...over,
});
const res = (over: Partial<ResourcePlanRow> = {}): ResourcePlanRow => ({
  id: 5, lessonId: 12, courseId: 3, organizationId: 7, title: 'Handout', source: 'upload',
  fileKey: 'lessons/12/resource/x.pdf', fileName: 'handout.pdf', mimeType: 'application/pdf', url: null, ...over,
});

describe('asset plan', () => {
  it('plans nothing for inactive, staged, quiz or session lessons', () => {
    expect(planLesson(lesson({ isActive: 0 }))).toEqual([]);
    expect(planLesson(lesson({ moduleId: null }))).toEqual([]);
    expect(planLesson(lesson({ contentType: 'quiz' }))).toEqual([]);
    expect(planLesson(lesson({ contentType: 'session' }))).toEqual([]);
    expect(lessonIndexable(lesson())).toBe(true);
  });

  it('a text lesson is its body; the version follows the body hash', () => {
    const [a] = planLesson(lesson());
    expect(a).toEqual(expect.objectContaining({ assetRef: 'lesson:12:body', contentType: 'article', read: { kind: 'article' }, organizationId: 7, courseId: 3, moduleId: 4, lessonId: 12 }));
    expect(planLesson(lesson({ bodyMd5: 'def' }))[0].sourceVersion).not.toBe(a.sourceVersion);
    expect(planLesson(lesson({ bodyMd5: null }))).toEqual([]);
  });

  it('a video is read through its captions when it has them, else through its speech and screen', () => {
    expect(planLesson(lesson({ contentType: 'video', captionKey: 'k.vtt', videoKey: 'v.mp4' }))).toEqual([
      expect.objectContaining({ assetRef: 'lesson:12:captions', contentType: 'video', read: { kind: 'captions', key: 'k.vtt' } }),
    ]);
    const bare = planLesson(lesson({ contentType: 'video', videoKey: 'v.mp4' }))[0];
    expect(bare).toEqual(expect.objectContaining({ assetRef: 'lesson:12:video', contentType: 'video', read: { kind: 'media', key: 'v.mp4', media: 'video' } }));
    expect(bare.sourceVersion).toBe('i1|video|v.mp4|v1');
    expect(planLesson(lesson({ contentType: 'video', contentUrl: 'https://youtu.be/x' }))[0]).toEqual(
      expect.objectContaining({ assetRef: 'lesson:12:link', read: { kind: 'unsupported', reason: REASONS.externalVideo } }),
    );
    expect(REASONS.externalVideo).toMatch(/Upload the video file/);
    expect(planLesson(lesson({ contentType: 'video', contentUrl: 'https://cdn.example.test/a.mp4' }))[0].read).toEqual({ kind: 'unsupported', reason: REASONS.videoLink });
  });

  it('video and audio files attached as resources are read like a caption-free video', () => {
    const res = (mime: string, name: string) =>
      planLesson(lesson(), [{ id: 5, lessonId: 12, courseId: 3, organizationId: 7, title: 'Talk', source: 'upload', fileKey: 'r', fileName: name, mimeType: mime, url: null }])
        .find((a) => a.assetRef === 'resource:5')!;
    expect(res('audio/mpeg', 'talk.mp3')).toEqual(expect.objectContaining({ contentType: 'audio', read: { kind: 'media', key: 'r', media: 'audio' } }));
    expect(res('video/mp4', 'demo.mp4')).toEqual(expect.objectContaining({ contentType: 'video', read: { kind: 'media', key: 'r', media: 'video' } }));
    expect(res('', 'answer-key walkthrough.mp4').read.kind).toBe('quarantined');
  });

  it('documents: PDF, text files and pictures are read; Office, SCORM and links are unsupported', () => {
    const doc = (mime: string, name: string) =>
      planLesson(lesson({ contentType: 'pdf', documentKey: 'd', documentMime: mime, documentName: name }))[0];
    expect(doc('application/pdf', 'a.pdf').read).toEqual({ kind: 'pdf', key: 'd' });
    expect(doc('text/plain', 'a.txt').read).toEqual({ kind: 'text', key: 'd', csv: false });
    expect(doc('text/csv', 'a.csv').read).toEqual({ kind: 'text', key: 'd', csv: true });
    expect(doc('application/vnd.openxmlformats-officedocument.presentationml.presentation', 'a.pptx')).toEqual(
      expect.objectContaining({ contentType: 'slides', read: { kind: 'unsupported', reason: REASONS.slides } }),
    );
    // A picture is read by the vision model, its caption is the lesson title; the reader version is in its version.
    const img = doc('image/png', 'a.png');
    expect(img).toEqual(expect.objectContaining({ contentType: 'image', read: { kind: 'image', key: 'd', caption: 'L' } }));
    expect(img.sourceVersion).toBe(`${INGEST_VERSION}|file|d|image/png|a.png|L|${VISION_READER_VERSION}`);
    const picture = planLesson(lesson(), [res({ title: 'Escalation flow', fileKey: 'p', fileName: 'flow.webp', mimeType: 'image/webp' })])[1];
    expect(picture).toEqual(expect.objectContaining({ assetRef: 'resource:5', contentType: 'image', read: { kind: 'image', key: 'p', caption: 'Escalation flow' } }));
    expect(planLesson(lesson(), [res({ title: 'Rubric', fileKey: 'p', fileName: 'r.png', mimeType: 'image/png' })])[1].read.kind).toBe('quarantined');
    expect(doc('application/pdf', 'Answer key.pdf').read).toEqual({ kind: 'quarantined', reason: REASONS.answerKeyFile });
    // A package in object storage is read (doc 08); one without a prefix or a lesson without one is not.
    const pkg = planLesson(lesson({ contentType: 'scorm', scormPackageId: 9, scormStoragePrefix: 'tenants/1/scorm/abc/', scormTitle: 'Safety', scormEntryPoint: 'index.html' }))[0];
    expect(pkg).toEqual(expect.objectContaining({ assetRef: 'lesson:12:scorm', contentType: 'scorm' }));
    expect(pkg.read).toEqual({ kind: 'scorm', packageId: 9, storagePrefix: 'tenants/1/scorm/abc/', title: 'Safety', entryPoint: 'index.html' });
    expect(pkg.sourceVersion).toBe(`${INGEST_VERSION}|scorm|9|tenants/1/scorm/abc/|${SCORM_READER_VERSION}`);
    expect(planLesson(lesson({ contentType: 'scorm', scormPackageId: 9 }))[0].read).toEqual({ kind: 'unsupported', reason: REASONS.scormLocal });
    expect(planLesson(lesson({ contentType: 'scorm' }))[0].read).toEqual({ kind: 'unsupported', reason: REASONS.scormNone });
    expect(planLesson(lesson({ contentType: 'link', contentUrl: 'https://example.test' }))[0].read).toEqual({ kind: 'unsupported', reason: REASONS.link });
  });

  it("includes the lesson's own resources; course files plan on their own", () => {
    const assets = planLesson(lesson(), [res(), res({ id: 6, lessonId: 99 })]);
    expect(assets.map((a) => a.assetRef)).toEqual(['lesson:12:body', 'resource:5']);
    expect(assets[1]).toEqual(expect.objectContaining({ contentType: 'pdf', moduleId: 4, lessonId: 12 }));
    const cf = planResource(res({ lessonId: null, id: 8, fileName: 'Instructor notes.pdf' }));
    expect(cf).toEqual(expect.objectContaining({ assetRef: 'course_resource:8', lessonId: null, moduleId: null }));
    expect(cf.read.kind).toBe('quarantined');
    expect(planResource(res({ source: 'link', fileKey: null, url: 'https://x' })).read).toEqual({ kind: 'unsupported', reason: REASONS.link });
  });

  it('parses asset refs back to their owner', () => {
    expect(parseAssetRef('lesson:12:body')).toEqual({ owner: 'lesson', lessonId: 12 });
    expect(parseAssetRef('resource:5')).toEqual({ owner: 'resource', resourceId: 5 });
    expect(parseAssetRef('course_resource:8')).toEqual({ owner: 'course_resource', resourceId: 8 });
    expect(parseAssetRef('scorm:1:x')).toBeNull();
  });
});
