import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';

import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { DEFAULT_SCORING, resolveRules } from '@/modules/leaderboard/points';

import type { LeaderboardService } from './leaderboard.service';
import type { ScoringRepository } from './scoring.repository';
import { SCORING_LOCKED_MESSAGE, ScoringService, scoringChangeTitle } from './scoring.service';

const scope = { organizationId: 7 } as unknown as OrgScope;
const admin = { userId: 1, firstName: 'Ana', lastName: 'Lee' } as AuthenticatedUser;

const current = (over: object = {}) => ({
  values: resolveRules(null),
  version: null,
  effectiveFrom: null,
  savedBy: null,
  locked: false,
  lockedBy: null,
  lockedAt: null,
  ...over,
});

const adjRow = (over: object = {}) => ({
  id: 9, public_id: 'uuid-9', user_id: 4, learner_first: 'Ben', learner_last: 'Mills',
  delta: 50, mode: 'add', reason: 'Great mentoring', created_at: 'now', created_by: 1,
  creator_first: 'Ana', creator_last: 'Lee', reverses_public_id: null, reversed: false, ...over,
});

function build(opts: { scoring?: object; repo?: object } = {}) {
  const repo = {
    insertVersion: jest.fn().mockResolvedValue(2),
    activeLearnerIds: jest.fn().mockResolvedValue([4, 5]),
    lock: jest.fn().mockResolvedValue(true),
    unlock: jest.fn().mockResolvedValue(true),
    findLearner: jest.fn().mockResolvedValue({ id: 4, isActive: true, name: 'Ben Mills' }),
    insertGuarded: jest.fn().mockResolvedValue({ kind: 'ok', id: 9, total: 150 }),
    findAdjustmentById: jest.fn().mockResolvedValue(adjRow()),
    findAdjustmentByPublicId: jest.fn().mockResolvedValue(adjRow()),
    listAdjustments: jest.fn().mockResolvedValue({ rows: [], total: 0 }),
    ...opts.repo,
  };
  const leaderboard = {
    currentScoring: jest.fn().mockResolvedValue(opts.scoring ?? current()),
  };
  const activity = { record: jest.fn().mockResolvedValue(undefined) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const svc = new ScoringService(
    repo as unknown as ScoringRepository,
    leaderboard as unknown as LeaderboardService,
    activity as never,
    notifications as never,
  );
  return { svc, repo, leaderboard, activity, notifications };
}

const save = (rules: Array<{ key: string; points?: number; enabled: boolean }>, gamificationEnabled = true) =>
  ({ gamificationEnabled, rules }) as never;

describe('ScoringService.saveRules', () => {
  it('refuses a Save while locked with 409', async () => {
    const { svc, repo } = build({ scoring: current({ locked: true }) });
    await expect(svc.saveRules(scope, admin, save([]))).rejects.toThrow(ConflictException);
    await expect(svc.saveRules(scope, admin, save([]))).rejects.toThrow(SCORING_LOCKED_MESSAGE);
    expect(repo.insertVersion).not.toHaveBeenCalled();
  });

  it('refuses an unknown rule key with 422', async () => {
    const { svc } = build();
    await expect(
      svc.saveRules(scope, admin, save([{ key: 'nope', points: 5, enabled: true }])),
    ).rejects.toThrow(UnprocessableEntityException);
  });

  it('writes no version and sends nothing when nothing changed', async () => {
    const { svc, repo, notifications, activity } = build();
    const r = await svc.saveRules(scope, admin, save([{ key: 'course_completed', points: 100, enabled: true }]));
    expect(r.changed).toEqual([]);
    expect(r.gamificationChanged).toBe(false);
    expect(repo.insertVersion).not.toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it('writes a version, records activity and notifies every active learner with the changed value', async () => {
    const { svc, repo, notifications, activity } = build();
    const r = await svc.saveRules(scope, admin, save([{ key: 'course_completed', points: 120, enabled: true }]));
    expect(r.changed).toHaveLength(1);
    expect(repo.insertVersion).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ source: 'save', savedBy: 1, gamificationEnabled: true }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userIds: [4, 5],
        type: 'scoring_rules_updated',
        title: 'Scoring rules updated: Course completed is now 120 points',
      }),
    );
    expect(activity.record).toHaveBeenCalledWith(scope, expect.objectContaining({ type: 'scoring_rules_saved' }));
  });

  it('sends the bell in chunks of 1,000 so a big org cannot pass the bind-parameter limit', async () => {
    const ids = Array.from({ length: 2500 }, (_, i) => i + 1);
    const { svc, notifications } = build({ repo: { activeLearnerIds: jest.fn().mockResolvedValue(ids) } });
    await svc.saveRules(scope, admin, save([{ key: 'course_completed', points: 120, enabled: true }]));
    const sizes = notifications.notify.mock.calls.map((c: any[]) => c[0].userIds.length);
    expect(sizes).toEqual([1000, 1000, 500]);
  });

  it('treats only the master switch changing as a change', async () => {
    const { svc, repo } = build();
    const r = await svc.saveRules(scope, admin, save([], false));
    expect(r.gamificationChanged).toBe(true);
    expect(repo.insertVersion).toHaveBeenCalledWith(scope, expect.objectContaining({ gamificationEnabled: false }));
  });

  it('409s when another admin took the version number first', async () => {
    const { svc } = build({ repo: { insertVersion: jest.fn().mockResolvedValue(null) } });
    await expect(
      svc.saveRules(scope, admin, save([{ key: 'course_completed', points: 120, enabled: true }])),
    ).rejects.toThrow(ConflictException);
  });
});

describe('scoringChangeTitle', () => {
  it('names the first change and counts the rest', () => {
    const changed = [
      { key: 'a', activity: 'Course completed', fromPoints: 100, toPoints: 120, fromEnabled: true, toEnabled: true },
      { key: 'b', activity: 'Top score (90%+)', fromPoints: 150, toPoints: 150, fromEnabled: true, toEnabled: false },
    ];
    expect(scoringChangeTitle(changed, true, false)).toBe(
      'Scoring rules updated: Course completed is now 120 points and 2 more',
    );
    expect(scoringChangeTitle([changed[1]], false, true)).toBe(
      'Scoring rules updated: Top score (90%+) is now off',
    );
    expect(scoringChangeTitle([], true, false)).toBe('Scoring rules updated: Points are now paused');
  });
});

describe('ScoringService.resetRules', () => {
  it('writes the defaults with source reset', async () => {
    const edited = current({
      version: 1,
      values: resolveRules({ ruleValues: { course_completed: 120 }, ruleEnabled: {}, gamificationEnabled: true }),
    });
    const { svc, repo } = build({ scoring: edited });
    const r = await svc.resetRules(scope, admin);
    expect(r.changed.map((c) => c.key)).toEqual(['course_completed']);
    expect(repo.insertVersion).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        source: 'reset',
        ruleValues: DEFAULT_SCORING.points,
        gamificationEnabled: true,
      }),
    );
  });

  it('refuses while locked', async () => {
    const { svc } = build({ scoring: current({ locked: true }) });
    await expect(svc.resetRules(scope, admin)).rejects.toThrow(ConflictException);
  });
});

describe('ScoringService lock and unlock', () => {
  it('409s a second lock and an unlock when not locked', async () => {
    const a = build({ repo: { lock: jest.fn().mockResolvedValue(false) } });
    await expect(a.svc.lock(scope, admin)).rejects.toThrow(ConflictException);
    const b = build({ repo: { unlock: jest.fn().mockResolvedValue(false) } });
    await expect(b.svc.unlock(scope, admin)).rejects.toThrow(ConflictException);
  });
});

describe('ScoringService.adjust', () => {
  const dto = (over: object = {}) => ({ userId: 4, mode: 'add', points: 50, reason: 'Great mentoring', ...over }) as never;

  it('adds points, notifies the learner and records activity', async () => {
    const { svc, notifications, activity } = build();
    const r = await svc.adjust(scope, admin, dto());
    expect(r.total).toBe(150);
    expect(r.adjustment.id).toBe('uuid-9');
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userIds: [4],
        type: 'points_awarded',
        title: 'You were awarded 50 points: Great mentoring',
      }),
    );
    expect(activity.record).toHaveBeenCalledWith(scope, expect.objectContaining({ type: 'points_adjusted' }));
  });

  it('passes a set total through as the target, for the repository to turn into a delta', async () => {
    const { svc, repo } = build();
    await svc.adjust(scope, admin, dto({ mode: 'set', points: 500 }));
    expect(repo.insertGuarded).toHaveBeenCalledWith(scope, expect.objectContaining({ mode: 'set', value: 500 }));
  });

  it('sends no bell for a removal', async () => {
    const { svc, notifications } = build({
      repo: { findAdjustmentById: jest.fn().mockResolvedValue(adjRow({ delta: -20 })) },
    });
    await svc.adjust(scope, admin, dto({ points: -20 }));
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('422s a result below zero and a set to the same total', async () => {
    const below = build({ repo: { insertGuarded: jest.fn().mockResolvedValue({ kind: 'belowZero' }) } });
    await expect(below.svc.adjust(scope, admin, dto({ points: -999 }))).rejects.toThrow(UnprocessableEntityException);
    const same = build({ repo: { insertGuarded: jest.fn().mockResolvedValue({ kind: 'sameTotal' }) } });
    await expect(same.svc.adjust(scope, admin, dto({ mode: 'set', points: 10 }))).rejects.toThrow(
      'The learner already has that total',
    );
  });

  it('404s a user outside the organization and 422s an inactive learner', async () => {
    const none = build({ repo: { findLearner: jest.fn().mockResolvedValue(null) } });
    await expect(none.svc.adjust(scope, admin, dto())).rejects.toThrow(NotFoundException);
    const off = build({ repo: { findLearner: jest.fn().mockResolvedValue({ id: 4, isActive: false, name: 'B' }) } });
    await expect(off.svc.adjust(scope, admin, dto())).rejects.toThrow('Learner is not active');
  });
});

describe('ScoringService.undo', () => {
  it('inserts the opposite delta with the reversed adjustment', async () => {
    const { svc, repo } = build();
    await svc.undo(scope, admin, 'uuid-9');
    expect(repo.insertGuarded).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({ mode: 'undo', value: -50, reversesId: 9, reason: 'Undo: Great mentoring' }),
    );
  });

  it('409s a double undo, from the flag or from the unique index race', async () => {
    const flagged = build({ repo: { findAdjustmentByPublicId: jest.fn().mockResolvedValue(adjRow({ reversed: true })) } });
    await expect(flagged.svc.undo(scope, admin, 'uuid-9')).rejects.toThrow('Already undone');
    const race = build({ repo: { insertGuarded: jest.fn().mockResolvedValue({ kind: 'alreadyReversed' }) } });
    await expect(race.svc.undo(scope, admin, 'uuid-9')).rejects.toThrow(ConflictException);
  });

  it('422s an undo of an undo and 404s an unknown id', async () => {
    const undoOfUndo = build({
      repo: { findAdjustmentByPublicId: jest.fn().mockResolvedValue(adjRow({ mode: 'undo', delta: -50 })) },
    });
    await expect(undoOfUndo.svc.undo(scope, admin, 'u')).rejects.toThrow('An undo cannot be undone');
    const none = build({ repo: { findAdjustmentByPublicId: jest.fn().mockResolvedValue(null) } });
    await expect(none.svc.undo(scope, admin, 'u')).rejects.toThrow(NotFoundException);
  });

  it('422s when undoing would take the total below zero', async () => {
    const { svc } = build({ repo: { insertGuarded: jest.fn().mockResolvedValue({ kind: 'belowZero' }) } });
    await expect(svc.undo(scope, admin, 'uuid-9')).rejects.toThrow(UnprocessableEntityException);
  });
});
