import type { LessonPlanContext } from './tutor-ingest.repository';
import { TutorIngestQueue } from './tutor-ingest.queue';

const row = (over: Partial<LessonPlanContext> = {}): LessonPlanContext => ({
  id: 12, organizationId: 7, courseId: 3, moduleId: 4, title: 'L', contentType: 'text', contentUrl: null,
  videoKey: null, captionKey: null, documentKey: null, documentName: null, documentMime: null, bodyMd5: 'abc',
  isActive: 1, scormPackageId: null, courseName: 'C', moduleTitle: 'M', gateOpen: true, ...over,
});

function make(opts: { ai?: boolean; rows?: LessonPlanContext[]; stored?: { assetRef: string; sourceVersion: string; status: string }[] }) {
  const repository = {
    lessonPlanRows: jest.fn().mockResolvedValue(opts.rows ?? [row()]),
    lessonResources: jest.fn().mockResolvedValue([]),
    storedSourcesOfLessons: jest.fn().mockResolvedValue(
      (opts.stored ?? []).map((s) => ({ lessonId: 12, updatedAt: new Date().toISOString(), ...s })),
    ),
    deleteSourcesByRefs: jest.fn().mockResolvedValue(0),
    deleteSourcesOfLesson: jest.fn().mockRejectedValue(new Error('db down')),
    markQueued: jest.fn().mockResolvedValue(undefined),
  };
  const writer = { write: jest.fn().mockResolvedValue(1) };
  const config = {
    get: (k: string) => (k === 'ai' ? { enabled: opts.ai !== false, apiKey: 'k' } : undefined),
    getOrThrow: () => 'postgres://x',
  };
  const queue = new TutorIngestQueue(config as never, repository as never, writer as never);
  const boss = { send: jest.fn().mockResolvedValue('job-1') };
  queue.attachBoss(boss as never);
  return { queue, repository, writer, boss };
}

describe('TutorIngestQueue', () => {
  it('queues a changed asset once, with singletonKey = asset_ref and the owner org as group', async () => {
    const { queue, repository, boss } = make({});
    await queue.enqueueLesson(12, 'saved');
    await queue.drain();
    expect(repository.markQueued).toHaveBeenCalledWith(expect.objectContaining({ assetRef: 'lesson:12:body' }));
    expect(boss.send).toHaveBeenCalledWith('tutor-ingest', { assetRef: 'lesson:12:body', reason: 'saved' }, {
      singletonKey: 'lesson:12:body', group: { id: '7' },
    });
  });

  it('skips an unchanged asset', async () => {
    const plain = make({});
    await plain.queue.enqueueLesson(12, 'first');
    await plain.queue.drain();
    const version = (plain.repository.markQueued.mock.calls[0][0] as { sourceVersion: string }).sourceVersion;
    const { queue, boss } = make({ stored: [{ assetRef: 'lesson:12:body', sourceVersion: version, status: 'ready' }] });
    await queue.enqueueLesson(12, 'saved');
    await queue.drain();
    expect(boss.send).not.toHaveBeenCalled();
  });

  it('a deactivated lesson loses its sources now; nothing is queued', async () => {
    const { queue, repository, boss } = make({
      rows: [row({ isActive: 0 })],
      stored: [{ assetRef: 'lesson:12:body', sourceVersion: 'v', status: 'ready' }, { assetRef: 'resource:5', sourceVersion: 'v', status: 'ready' }],
    });
    await queue.enqueueLesson(12, 'saved');
    expect(repository.deleteSourcesByRefs).toHaveBeenCalledWith(['lesson:12:body', 'resource:5']);
    expect(boss.send).not.toHaveBeenCalled();
  });

  it('does nothing beyond deletes when AI is off or the org has not switched the tutor on', async () => {
    for (const setup of [{ ai: false }, { rows: [row({ gateOpen: false })] }]) {
      const { queue, repository, boss, writer } = make(setup);
      await queue.enqueueLesson(12, 'saved');
      await queue.drain();
      expect(repository.markQueued).not.toHaveBeenCalled();
      expect(writer.write).not.toHaveBeenCalled();
      expect(boss.send).not.toHaveBeenCalled();
    }
  });

  it('writes unsupported assets directly, without a job', async () => {
    const { queue, writer, boss } = make({ rows: [row({ contentType: 'scorm', scormPackageId: 2 })] });
    await queue.enqueueLesson(12, 'saved');
    await queue.drain();
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({ assetRef: 'lesson:12:scorm' }),
      expect.objectContaining({ status: 'unsupported', chunks: [] }),
    );
    expect(boss.send).not.toHaveBeenCalled();
  });

  it('never throws into the caller', async () => {
    const { queue } = make({});
    await expect(queue.removeLesson(12)).resolves.toBeUndefined();
  });
});
