import { leaderboardName, toNameDisplay } from '@/common/leaderboard-privacy';
import type { OrgScope } from '@/database/org-scope';

import type { LeaderboardRepository, LeaderboardRow } from './leaderboard.repository';
import { LeaderboardService, badgeLabel, publicRank, quarterStartOf } from './leaderboard.service';

/**
 * Leaderboard privacy (0064). These pin the guarantees the privacy notice and
 * the DPIA rely on: an opted-out learner keeps their points but appears in no
 * ranking, the remaining ranks have no gap that points at them, and colleagues
 * are named by the organization's chosen display.
 */

const scope = { organizationId: 7 } as unknown as OrgScope;

function row(id: number, first: string, last: string, points: number, hidden = 0): LeaderboardRow {
  return {
    id,
    first_name: first,
    last_name: last,
    department: 'QA',
    avatar_url: null,
    leaderboard_hidden: hidden,
    passed: 1,
    attempts: 1,
    avg_score: 80,
    courses_month: 1,
    points,
    month_points: points,
    last_earned_at: `2026-11-0${id}T10:00:00Z`,
    completed_lessons: 1,
    assigned_lessons: 2,
  } as LeaderboardRow;
}

const noVersion = {
  version: null, rule_values: null, rule_enabled: null, gamification_enabled: null,
  effective_from: null, saved_by: null, saved_by_first: null, saved_by_last: null,
  locked: false, locked_by: null, locked_by_first: null, locked_by_last: null, locked_at: null,
};

function service(
  rows: LeaderboardRow[],
  settings = { leaderboard_enabled: 1, leaderboard_name_display: 'initial' },
  scoringState: object = noVersion,
  history: object[] = [],
) {
  const repo = {
    standings: jest.fn().mockResolvedValue(rows),
    settings: jest.fn().mockResolvedValue(settings),
    scoringState: jest.fn().mockResolvedValue(scoringState),
    history: jest.fn().mockResolvedValue(history),
  } as unknown as LeaderboardRepository;
  return new LeaderboardService(repo);
}

describe('leaderboardName', () => {
  it('shows first name and last initial by default', () => {
    expect(leaderboardName('Priya', 'Sharma', 'initial')).toBe('Priya S.');
  });
  it('shows the full name when the organization chose it', () => {
    expect(leaderboardName('Priya', 'Sharma', 'full')).toBe('Priya Sharma');
  });
  it('copes with a missing surname', () => {
    expect(leaderboardName('Priya', '', 'initial')).toBe('Priya');
  });
  it('treats an unknown stored value as the private display', () => {
    expect(toNameDisplay('nickname')).toBe('initial');
    expect(toNameDisplay(null)).toBe('initial');
  });
});

describe('LeaderboardService.standings tie order', () => {
  // A full tie (0 points, same completion, no badges) used to keep the SQL
  // order, which has no unique ORDER BY, so a rank could flip between two
  // reads and an AI report written a minute earlier looked out of date.
  function tied(id: number): LeaderboardRow {
    return { ...row(id, `P${id}`, 'Tie', 0), last_earned_at: null } as LeaderboardRow;
  }
  const leaders = [row(1, 'Asha', 'Rao', 500), row(2, 'Ben', 'Mills', 400), row(3, 'Chen', 'Li', 300)];

  it('ranks fully tied learners by id, whatever order the database returns', async () => {
    const one = await service([...leaders, tied(9), tied(5), tied(7)]).standings(scope);
    const two = await service([tied(7), ...leaders, tied(5), tied(9)]).standings(scope);
    expect(one.ranked.map((e) => e.id)).toEqual([1, 2, 3, 5, 7, 9]);
    expect(two.ranked.map((e) => e.id)).toEqual(one.ranked.map((e) => e.id));
    expect(one.byMonth.map((e) => e.id).slice(3)).toEqual([5, 7, 9]);
  });
});

describe('LeaderboardService.standings privacy', () => {
  const rows = [
    row(1, 'Asha', 'Rao', 500),
    row(2, 'Ben', 'Mills', 400, 1), // opted out, would be #2
    row(3, 'Chen', 'Li', 300),
    row(4, 'Dev', 'Patel', 200),
  ];

  it('keeps an opted-out learner in entries with their points', async () => {
    const s = await service(rows).standings(scope);
    const ben = s.entries.find((e) => e.id === 2)!;
    expect(ben.points).toBe(400);
    expect(ben.hidden).toBe(true);
    expect(ben.rank).toBe(0);
  });

  it('ranks only participants, with no gap in the numbering', async () => {
    const s = await service(rows).standings(scope);
    expect(s.ranked.map((e) => e.id)).toEqual([1, 3, 4]);
    expect(s.ranked.map((e) => e.rank)).toEqual([1, 2, 3]);
    expect(s.byMonth.map((e) => e.id)).not.toContain(2);
    expect(s.hiddenCount).toBe(1);
  });

  it('never names an opted-out learner in recognition', async () => {
    const only = [row(2, 'Ben', 'Mills', 900, 1), row(3, 'Chen', 'Li', 10)];
    const s = await service(only).standings(scope);
    expect(s.recognition.learnerOfMonth?.id).toBe(3);
  });

  it('carries the public name per the organization display', async () => {
    const initial = await service(rows).standings(scope);
    expect(initial.ranked[0].publicName).toBe('Asha R.');
    expect(initial.ranked[0].name).toBe('Asha Rao');

    const full = await service(rows, { leaderboard_enabled: 1, leaderboard_name_display: 'full' }).standings(scope);
    expect(full.ranked[0].publicName).toBe('Asha Rao');
  });

  it('gives no public rank when hidden or when the board is off', async () => {
    const on = await service(rows).standings(scope);
    expect(publicRank(on, on.entries.find((e) => e.id === 3)!)).toBe(2);
    expect(publicRank(on, on.entries.find((e) => e.id === 2)!)).toBeNull();

    const off = await service(rows, { leaderboard_enabled: 0, leaderboard_name_display: 'initial' }).standings(scope);
    expect(off.settings.enabled).toBe(false);
    expect(publicRank(off, off.entries.find((e) => e.id === 3)!)).toBeNull();
  });
});

describe('LeaderboardService badges (learner run 2026-12-03)', () => {
  it('counts EARNED badges, not assessments passed', async () => {
    const r = { ...row(1, 'Keerthi', 'R', 1180), passed: 1, badge_count: 7 } as LeaderboardRow;
    const s = await service([r]).standings(scope);
    expect(s.entries[0].badges).toBe(7);
    expect(s.entries[0].passed).toBe(1);
  });
  it('keeps the Assessment Topper on passes', async () => {
    const a = { ...row(1, 'Asha', 'Rao', 500), passed: 5, attempts: 5, badge_count: 0 } as LeaderboardRow;
    const b = { ...row(2, 'Ben', 'Mills', 400), passed: 1, attempts: 1, badge_count: 9 } as LeaderboardRow;
    const s = await service([a, b]).standings(scope);
    expect(s.recognition.assessmentTopper?.passed).toBe(5);
  });
});

describe('LeaderboardService scoring (0095)', () => {
  it('gives the defaults when the organization never saved', async () => {
    const c = await service([]).currentScoring(scope);
    expect(c.version).toBeNull();
    expect(c.locked).toBe(false);
    expect(c.values.gamificationEnabled).toBe(true);
    expect(c.values.points.course_completed).toBe(100);
  });

  it('passes paused, locked and version through standings, keeping real totals', async () => {
    const state = {
      ...noVersion, version: 3, rule_values: {}, rule_enabled: {}, gamification_enabled: false,
      locked: true, locked_at: '2026-12-07T10:00:00Z', locked_by: 5, locked_by_first: 'Ana', locked_by_last: 'Lee',
    };
    const s = await service([row(1, 'Asha', 'Rao', 500)], undefined, state).standings(scope);
    expect(s.scoring).toMatchObject({ paused: true, locked: true, version: 3 });
    expect(s.entries[0].points).toBe(500);
  });

  it('words a manual adjustment by its sign and uses the reason as the detail', async () => {
    const history = [
      { user_id: 1, rule: 'manual_adjustment', points: 50, earned_at: 'x', detail: 'Great mentoring' },
      { user_id: 1, rule: 'manual_adjustment', points: -20, earned_at: 'y', detail: 'Duplicate award' },
      { user_id: 1, rule: 'community_post', points: 10, earned_at: 'z', detail: 'Tip' },
    ];
    const rows = await service([], undefined, noVersion, history).history(scope, 1);
    expect(rows[0]).toMatchObject({ activity: 'Awarded by L&D', detail: 'Great mentoring', points: 50 });
    expect(rows[1]).toMatchObject({ activity: 'Adjusted by L&D', points: -20 });
    expect(rows[2].activity).toBe('Community post');
  });
});

/*
 * The admin board's extra figures (2026-12-08, v2 admin leaderboard). The
 * repository is mocked; these pin the shaping: quarter boundaries, the streak
 * reusing Home's definition, badges labelled from the catalogue or the path.
 */
describe('admin board details', () => {
  const day = (offset: number) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - offset);
    return d.toISOString().slice(0, 10);
  };

  function detailsService(extras: object[], days: object[], badges: object[], feed: object[] = []) {
    const repo = {
      adminExtras: jest.fn().mockResolvedValue(extras),
      activityDays: jest.fn().mockResolvedValue(days),
      earnedBadges: jest.fn().mockResolvedValue(badges),
      recentAchievements: jest.fn().mockResolvedValue(feed),
    } as unknown as LeaderboardRepository;
    return { svc: new LeaderboardService(repo), repo };
  }

  it('starts the quarter on its first month', () => {
    expect(quarterStartOf('2026-01')).toBe('2026-01-01');
    expect(quarterStartOf('2026-03')).toBe('2026-01-01');
    expect(quarterStartOf('2026-05')).toBe('2026-04-01');
    expect(quarterStartOf('2026-12')).toBe('2026-10-01');
  });

  it('labels catalogue badges, path badges and unknown keys', () => {
    expect(badgeLabel('first_steps', null, null).label).toBe('First Steps');
    expect(badgeLabel('journey:12', 'Compliant 2026', 'shield')).toEqual({ label: 'Compliant 2026', icon: 'shield' });
    expect(badgeLabel('journey:12', null, null)).toEqual({ label: 'Path complete', icon: 'award' });
    expect(badgeLabel('mystery', null, null)).toEqual({ label: 'mystery', icon: 'award' });
  });

  it('builds streak, quarter points, weekly gain, courses and badges per learner', async () => {
    const { svc, repo } = detailsService(
      [{ user_id: 1, quarter_points: '300', gain_all: '50', gain_month: '40', gain_quarter: '50', courses_all: '4', courses_month: '1', courses_quarter: '2' }],
      [{ user_id: 1, day: day(0) }, { user_id: 1, day: day(1) }, { user_id: 1, day: day(2) }, { user_id: 2, day: day(5) }],
      [{ user_id: 1, badge_key: 'first_steps', earned_at: '2026-12-01T10:00:00Z', journey_badge_label: null, journey_badge_icon: null }],
    );
    const map = await svc.adminDetails(scope, '2026-12');
    expect(repo.adminExtras).toHaveBeenCalledWith(scope, '2026-12', '2026-10-01');
    expect(map.get(1)).toEqual({
      streak: 3,
      quarterPoints: 300,
      weekGain: { all: 50, month: 40, quarter: 50 },
      coursesCompleted: { all: 4, month: 1, quarter: 2 },
      badgeList: [{ key: 'first_steps', label: 'First Steps', icon: 'target', earnedAt: '2026-12-01T10:00:00Z' }],
    });
    // Learned 5 days ago only: no current streak.
    expect(map.get(2)?.streak).toBe(0);
  });

  it('names the feed with full names and labels badge events', async () => {
    const { svc } = detailsService([], [], [], [
      { type: 'badge', user_id: 3, first_name: 'Asha', last_name: 'Rao', department: null, avatar_url: null, badge_key: 'quick_learner', title: null, at: '2026-12-08T09:00:00Z' },
      { type: 'course', user_id: 4, first_name: 'Ravi', last_name: 'Iyer', department: 'Sales', avatar_url: null, badge_key: null, title: 'Data Privacy Basics', at: '2026-12-07T09:00:00Z' },
    ]);
    const feed = await svc.recentAchievements(scope, 6);
    expect(feed).toEqual([
      { type: 'badge', userId: 3, name: 'Asha Rao', dept: null, avatarUrl: null, title: 'Quick Learner', at: '2026-12-08T09:00:00Z' },
      { type: 'course', userId: 4, name: 'Ravi Iyer', dept: 'Sales', avatarUrl: null, title: 'Data Privacy Basics', at: '2026-12-07T09:00:00Z' },
    ]);
  });
});
