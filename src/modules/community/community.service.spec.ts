import { ForbiddenException, NotFoundException } from '@nestjs/common';

import { normalizeReactionCounts } from '@/common/community-reactions';

import { CommunityService } from './community.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
const learner = { userId: 10, firstName: 'Asha', lastName: 'Rao', role: 'learner' } as any;
const admin = { userId: 99, firstName: 'Lee', lastName: 'Admin', role: 'admin' } as any;
const POST = { id: 5, publicId: 'p-uuid', userId: 10, type: 'question' };

function makeRepo(overrides: Partial<Record<string, any>> = {}) {
  return {
    communityEnabled: jest.fn().mockResolvedValue(true),
    findPost: jest.fn().mockResolvedValue(POST),
    findReply: jest.fn().mockResolvedValue(null),
    createReply: jest.fn().mockResolvedValue({ id: 300 }),
    setPostReaction: jest.fn().mockResolvedValue({ total: 2, counts: { helpful: 1, agree: 1 } }),
    removePostReaction: jest.fn().mockResolvedValue({ total: 1, counts: { agree: 1 } }),
    postReactors: jest.fn().mockResolvedValue([]),
    reactors: jest.fn().mockResolvedValue([]),
    reactionSummary: jest.fn().mockResolvedValue({ total: 0, counts: {} }),
    findVisibleReply: jest.fn().mockResolvedValue({ id: 200, postId: 5 }),
    setReplyReaction: jest.fn().mockResolvedValue({ total: 1, counts: { helpful: 1 } }),
    removeReplyReaction: jest.fn().mockResolvedValue({ total: 0, counts: {} }),
    ...overrides,
  } as any;
}

function makeService(repo = makeRepo()) {
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) } as any;
  const svc = new CommunityService(repo, notifications, {} as any);
  return { svc, repo, notifications };
}

describe('normalizeReactionCounts', () => {
  it('fills every kind, keeps positive integers and drops unknown kinds', () => {
    expect(normalizeReactionCounts({ helpful: 2, love: 9, agree: -1 })).toEqual({
      like: 0,
      helpful: 2,
      insightful: 0,
      thanks: 0,
      great_explanation: 0,
      agree: 0,
    });
    expect(normalizeReactionCounts(null).like).toBe(0);
  });
});

describe('CommunityService reactions', () => {
  it('sets a reaction and returns the full state', async () => {
    const { svc, repo } = makeService();
    const r = await svc.react(scope, learner, 5, 'helpful');
    expect(repo.setPostReaction).toHaveBeenCalledWith(scope, 5, 10, 'helpful');
    expect(r).toMatchObject({ myReaction: 'helpful', liked: true, likeCount: 2 });
    expect(r.reactions).toMatchObject({ helpful: 1, agree: 1, like: 0 });
  });

  it('removing returns no reaction of mine', async () => {
    const { svc } = makeService();
    const r = await svc.unreact(scope, learner, 5);
    expect(r).toMatchObject({ myReaction: null, liked: false, likeCount: 1 });
  });

  it('the old like route is the like reaction', async () => {
    const { svc, repo } = makeService();
    expect(await svc.like(scope, learner, 5)).toEqual({ liked: true, likeCount: 2 });
    expect(repo.setPostReaction).toHaveBeenCalledWith(scope, 5, 10, 'like');
  });

  it('a missing post is 404 and a switched-off community is 403', async () => {
    await expect(
      makeService(makeRepo({ findPost: jest.fn().mockResolvedValue(null) })).svc.react(scope, learner, 5, 'like'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      makeService(makeRepo({ communityEnabled: jest.fn().mockResolvedValue(false) })).svc.react(scope, admin, 5, 'like'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('the admin view carries full participant details and counts', async () => {
    const repo = makeRepo({
      postReactors: jest.fn().mockResolvedValue([
        { author_id: 1, first_name: 'Asha', last_initial: 'R', author_name: 'Asha Rao', author_email: 'a@x.test', avatar_url: null, author_portal: 'learner', department: 'Ops', kind: 'agree', created_at: 't1' },
        { author_id: 2, first_name: 'Ben', last_initial: 'K', author_name: 'Ben Kumar', author_email: 'b@x.test', avatar_url: null, author_portal: 'admin', department: null, kind: 'agree', created_at: 't2' },
      ]),
    });
    repo.reactionSummary.mockResolvedValue({ total: 2, counts: { agree: 2 } });
    const r = await makeService(repo).svc.adminPostReactors(scope, 5);
    expect(r.total).toBe(2);
    expect(r.counts.agree).toBe(2);
    expect(r.reactors[0]).toEqual({
      userId: 1, name: 'Asha Rao', email: 'a@x.test', department: 'Ops', avatar: null, portal: 'learner', kind: 'agree', reactedAt: 't1',
    });
  });
});

describe('CommunityService.reply threading', () => {
  it('a top-level reply has no parent and tells the post author only', async () => {
    const { svc, repo, notifications } = makeService();
    const r = await svc.reply(scope, { ...learner, userId: 11 }, 5, { body: 'Answer' });
    expect(repo.createReply).toHaveBeenCalledWith(expect.objectContaining({ parentReplyId: null }));
    expect(r.reply.parentReplyId).toBeNull();
    expect(notifications.notify).toHaveBeenCalledTimes(1);
    expect(notifications.notify.mock.calls[0][0].userIds).toEqual([10]);
  });

  it('the asker responding to an answer files under it and tells only the answerer', async () => {
    const repo = makeRepo({
      findReply: jest.fn().mockResolvedValue({ id: 200, userId: 11, postId: 5, parentReplyId: null }),
    });
    const { svc, notifications } = makeService(repo);
    const r = await svc.reply(scope, learner, 5, { body: 'Thanks', parentReplyId: 200 });
    expect(r.reply).toMatchObject({ parentReplyId: 200, isPostAuthor: true });
    expect(notifications.notify).toHaveBeenCalledTimes(1);
    expect(notifications.notify.mock.calls[0][0]).toMatchObject({ userIds: [11], title: 'Someone responded to your answer' });
  });

  it('a response to a response stays one level deep', async () => {
    const repo = makeRepo({
      findReply: jest.fn().mockResolvedValue({ id: 201, userId: 11, postId: 5, parentReplyId: 200 }),
    });
    const { svc } = makeService(repo);
    await svc.reply(scope, admin, 5, { body: 'Agreed', parentReplyId: 201 });
    expect(repo.createReply).toHaveBeenCalledWith(expect.objectContaining({ parentReplyId: 200 }));
  });

  it('a parent on another post is not found', async () => {
    const repo = makeRepo({
      findReply: jest.fn().mockResolvedValue({ id: 201, userId: 11, postId: 6, parentReplyId: null }),
    });
    await expect(
      makeService(repo).svc.reply(scope, learner, 5, { body: 'x', parentReplyId: 201 }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(repo.createReply).not.toHaveBeenCalled();
  });

  it('an admin reply is marked as staff', async () => {
    const { svc } = makeService();
    const r = await svc.reply(scope, admin, 5, { body: 'From L&D' });
    expect(r.reply.author.isStaff).toBe(true);
  });
});

describe('CommunityService kudos highlights (2026-12-09)', () => {
  const kudosRow = (recipientId: number) => ({
    public_id: 'k-1', type: 'kudos', title: null, body: 'Thanks', reply_count: 0, like_count: 0,
    created_at: 't', edited_at: null, liked_by_me: false, my_reaction: null, reaction_counts: {},
    author_id: 11, author_first_name: 'Ben', author_last_initial: 'K', avatar_url: null, author_portal: 'learner',
    cert_public_id: null, hashtags: [], recipient_id: recipientId, recipient_first_name: 'Asha',
    recipient_last_initial: 'R', recipient_avatar: null,
  });

  it('marks a kudos post as mine only for the person recognised', async () => {
    const repo = makeRepo({ feedFor: jest.fn().mockResolvedValue([kudosRow(10), kudosRow(12)]) });
    const r: any = await makeService(repo).svc.feed(scope, learner, {} as any);
    expect(r.posts[0].recipient).toMatchObject({ name: 'Asha R.', isMe: true });
    expect(r.posts[1].recipient.isMe).toBe(false);
  });

  it('the kudos board carries the caller standing, even when hidden', async () => {
    const repo = makeRepo({
      kudosLeaderboard: jest.fn().mockResolvedValue([]),
      leaderboardSettings: jest.fn().mockResolvedValue({ leaderboard_enabled: 1, leaderboard_name_display: 'first_initial' }),
      kudosStanding: jest.fn().mockResolvedValue({ received: 3, rank: null, total: 4, hidden: 1 }),
    });
    const r = await makeService(repo).svc.kudosLeaderboard(scope, learner);
    expect(repo.kudosStanding).toHaveBeenCalledWith(scope, 10);
    expect(r.you).toEqual({ received: 3, rank: null, total: 4, hidden: true });
  });
});


const reactor = (id: number, kind: string) => ({
  author_id: id, first_name: `P${id}`, last_initial: 'Q', author_name: `P${id} Quill`, author_email: null,
  avatar_url: null, author_portal: 'learner', department: null, kind, created_at: 't',
});

describe('CommunityService reply reactions (2026-12-09)', () => {
  it('sets a reaction on a visible reply and returns the full state, without notifying', async () => {
    const { svc, repo, notifications } = makeService();
    const r = await svc.reactToReply(scope, learner, 200, 'helpful');
    expect(repo.findVisibleReply).toHaveBeenCalledWith(scope, 200);
    expect(repo.setReplyReaction).toHaveBeenCalledWith(scope, 200, 10, 'helpful');
    expect(r).toEqual({
      myReaction: 'helpful', liked: true, likeCount: 1,
      reactions: { like: 0, helpful: 1, insightful: 0, thanks: 0, great_explanation: 0, agree: 0 },
    });
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('a kind change moves the one count; removing clears my reaction', async () => {
    const repo = makeRepo({ setReplyReaction: jest.fn().mockResolvedValue({ total: 1, counts: { agree: 1 } }) });
    const { svc } = makeService(repo);
    const changed = await svc.reactToReply(scope, learner, 200, 'agree');
    expect(changed.likeCount).toBe(1);
    expect(changed.reactions).toMatchObject({ helpful: 0, agree: 1 });
    const off = await svc.unreactToReply(scope, learner, 200);
    expect(repo.removeReplyReaction).toHaveBeenCalledWith(scope, 200, 10);
    expect(off).toMatchObject({ myReaction: null, liked: false, likeCount: 0 });
  });

  it('a missing, deleted, foreign or hidden-post reply is 404 Reply not found; a switched-off community is 403', async () => {
    const hidden = makeRepo({ findVisibleReply: jest.fn().mockResolvedValue(null) });
    const { svc } = makeService(hidden);
    await expect(svc.reactToReply(scope, learner, 200, 'like')).rejects.toThrow(new NotFoundException('Reply not found'));
    await expect(svc.unreactToReply(scope, admin, 200)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.replyLikers(scope, learner, 200)).rejects.toBeInstanceOf(NotFoundException);
    expect(hidden.setReplyReaction).not.toHaveBeenCalled();
    expect(hidden.removeReplyReaction).not.toHaveBeenCalled();
    await expect(
      makeService(makeRepo({ communityEnabled: jest.fn().mockResolvedValue(false) })).svc.reactToReply(scope, admin, 200, 'like'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('reply likers list first name + last initial with exact counts', async () => {
    const repo = makeRepo({
      reactors: jest.fn().mockResolvedValue([reactor(10, 'thanks'), reactor(11, 'agree')]),
      reactionSummary: jest.fn().mockResolvedValue({ total: 2, counts: { thanks: 1, agree: 1 } }),
    });
    const r = await makeService(repo).svc.replyLikers(scope, learner, 200);
    expect(repo.reactors).toHaveBeenCalledWith(scope, { replyId: 200 }, 500);
    expect(r.total).toBe(2);
    expect(r.likers[0]).toEqual({ user_id: 10, name: 'P10 Q.', avatar: null, is_me: true, is_staff: false, kind: 'thanks' });
    expect(r.counts).toMatchObject({ thanks: 1, agree: 1, like: 0 });
  });

  it('replies in the detail carry myReaction and the full per-kind map', async () => {
    const repo = makeRepo({
      getPost: jest.fn().mockResolvedValue({
        public_id: 'p', type: 'question', author_id: 10, first_name: 'Asha', last_initial: 'R',
        reaction_counts: {}, my_reaction: null, recent_reactor: null, hashtags: [],
      }),
      listReplies: jest.fn().mockResolvedValue([{
        id: 200, parent_reply_id: null, body: 'x', like_count: 2, created_at: 't', edited_at: null,
        author_id: 11, first_name: 'Ben', last_initial: 'K', author_name: 'Ben Kumar', avatar_url: null,
        author_portal: 'learner', liked_by_me: true, my_reaction: 'agree', reaction_counts: { agree: 1, thanks: 1 },
      }]),
    });
    const r = await makeService(repo).svc.detail(scope, learner, 5);
    expect(r.replies[0]).toMatchObject({ likeCount: 2, likedByMe: true, myReaction: 'agree' });
    expect(r.replies[0].reactions).toEqual({ like: 0, helpful: 0, insightful: 0, thanks: 1, great_explanation: 0, agree: 1 });
  });
});

describe('CommunityService who reacted + recent reactor (2026-12-09)', () => {
  it('post likers: counts and total come from the aggregate, exact past the 500 cap', async () => {
    const shown = Array.from({ length: 500 }, (_, i) => reactor(1000 + i, 'like'));
    const repo = makeRepo({
      reactors: jest.fn().mockResolvedValue(shown),
      reactionSummary: jest.fn().mockResolvedValue({ total: 740, counts: { like: 600, helpful: 140 } }),
    });
    const r = await makeService(repo).svc.postLikers(scope, learner, 5);
    expect(repo.reactors).toHaveBeenCalledWith(scope, { postId: 5 }, 500);
    expect(repo.reactionSummary).toHaveBeenCalledWith(scope, { postId: 5 });
    expect(r.likers).toHaveLength(500);
    expect(r.total).toBe(740);
    expect(r.counts).toMatchObject({ like: 600, helpful: 140, agree: 0 });
  });

  const postRow = (recent: any) => ({
    public_id: 'p', type: 'question', title: 'T', body: null, reply_count: 0, like_count: 340, created_at: 't',
    edited_at: null, author_id: 11, first_name: 'Ben', last_initial: 'K', author_name: 'Ben Kumar',
    avatar_url: null, author_portal: 'learner', liked_by_me: false, my_reaction: null, reaction_counts: { like: 340 },
    recent_reactor: recent, hashtags: [],
  });

  it('names the recent reactor as first name + last initial for a learner, full name for an admin, null when none', async () => {
    const meera = { first_name: 'Meera', last_initial: 'K', full_name: 'Meera Kapoor' };
    const repo = makeRepo({
      feedFor: jest.fn().mockResolvedValue([postRow(meera), postRow(null)]),
      adminFeed: jest.fn().mockResolvedValue([postRow(meera)]),
      countForAdmin: jest.fn().mockResolvedValue(1),
    });
    const { svc } = makeService(repo);
    const feed: any = await svc.feed(scope, learner, {} as any);
    expect(feed.posts[0].recentReactor).toEqual({ name: 'Meera K.' });
    expect(feed.posts[1].recentReactor).toBeNull();
    // The caller is excluded in SQL: the repository is asked with the caller's id.
    expect(repo.feedFor).toHaveBeenCalledWith(scope, 10, expect.anything());
    const adminFeed: any = await svc.adminFeed(scope, admin, {});
    expect(adminFeed.posts[0].recentReactor).toEqual({ name: 'Meera Kapoor' });
    expect(repo.adminFeed).toHaveBeenCalledWith(scope, 99, expect.anything());
  });
});
