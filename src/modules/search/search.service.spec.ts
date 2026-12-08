import { nextLessonOf } from '@/modules/learner/learner.service';

import { likePattern, postSnippet, SearchService } from './search.service';

describe('search helpers', () => {
  it('escapes ILIKE wildcards so they match themselves', () => {
    expect(likePattern('50%')).toBe('%50\\%%');
    expect(likePattern('a_b')).toBe('%a\\_b%');
    expect(likePattern('c\\d')).toBe('%c\\\\d%');
  });

  it('shows a post by its title, else the start of its body on one line', () => {
    expect(postSnippet('Title', 'body')).toBe('Title');
    expect(postSnippet(null, 'one\n\ntwo')).toBe('one two');
    const long = postSnippet(null, 'x'.repeat(200), 10);
    expect(long).toHaveLength(10);
    expect(long.endsWith('…')).toBe(true);
  });

  it('describes the next lesson by its public id, or null when there is none', () => {
    expect(nextLessonOf(undefined)).toBeNull();
    expect(
      nextLessonOf({ lesson_id: 4, lesson_public_id: 'u-1', title: 'Intro', content_type: 'video', duration_minutes: 12 }),
    ).toEqual({ id: 'u-1', title: 'Intro', content_type: 'video', duration_minutes: 12, resume_seconds: null, started: false });
    // A video watched to 15:12 is resumable from there, and counts as started.
    expect(
      nextLessonOf({ lesson_id: 4, lesson_public_id: 'u-1', title: 'Intro', content_type: 'video', duration_minutes: 12, resume_seconds: 912, started: false }),
    ).toMatchObject({ resume_seconds: 912, started: true });
    expect(
      nextLessonOf({ lesson_id: 4, lesson_public_id: null, title: null, content_type: null, duration_minutes: null })?.id,
    ).toBe(4);
  });
});

describe('SearchService', () => {
  const repo = {
    courses: jest.fn().mockResolvedValue([{ id: 1, public_id: 'c-1', name: 'Excel', category: null, thumbnail_url: null, assigned: true }]),
    paths: jest.fn().mockResolvedValue([]),
    sessions: jest.fn().mockResolvedValue([]),
    communityEnabled: jest.fn(),
    posts: jest.fn().mockResolvedValue([{ public_id: 'p-1', type: 'question', title: null, body: 'Hi', created_at: 'x', first_name: 'Asha', last_name: 'Rao' }]),
    people: jest.fn().mockResolvedValue([]),
    certificates: jest.fn().mockResolvedValue([]),
  };
  const scope = { organizationId: 7, platformOrganizationId: 1 } as never;

  it('searches posts only while the community is on', async () => {
    const service = new SearchService(repo as never);
    repo.communityEnabled.mockResolvedValueOnce(false);
    const off = await service.search(scope, 3, 'ex');
    expect(off.posts).toEqual([]);
    expect(repo.posts).not.toHaveBeenCalled();

    repo.communityEnabled.mockResolvedValueOnce(true);
    const on = await service.search(scope, 3, 'ex');
    expect(on.posts).toEqual([{ id: 'p-1', type: 'question', text: 'Hi', author: 'Asha R.', created_at: 'x' }]);
    expect(on.courses[0]).toMatchObject({ id: 'c-1', assigned: true });
  });
});
