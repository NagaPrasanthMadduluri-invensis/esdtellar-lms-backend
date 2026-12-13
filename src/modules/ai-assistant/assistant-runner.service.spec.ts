import { Pseudonyms } from './assistant-guards';
import { PLAYBOOK, playbookFor } from './assistant-playbook';
import { AssistantRunnerService, CourseRefs, type RunContext } from './assistant-runner.service';
import type { ValidCall } from './assistant-tools';

const scope = { organizationId: 7, platformOrganizationId: 1 } as never;

const call = (over: Partial<ValidCall>): ValidCall => ({
  name: 'org_overview', period: { key: 'year', window: 'year', range: null }, departments: [], locations: [], levels: [],
  metrics: [], comparePrevious: false, groupBy: null, by: null, members: [], courseIds: [], allCourses: false,
  personId: null, personRef: null, goal: null, ...over,
} as ValidCall);

function setup(permissions: string[] = ['view_dashboard', 'view_reports']) {
  const analytics = {
    dashboard: jest.fn().mockResolvedValue({
      headline: { totalLearners: 30, activeLearners: 20, assigned: 40, completionRate: 50, inProgress: 10, overdue: 3 },
      engagement: { avgScore: 70, passRate: 80, totalHours: 100, avgHoursPerLearner: 3, hoursThisMonth: 12, certificatesIssued: 4, activeCourses: 6 },
      statusBreakdown: [], insights: [{ text: 'Tiny team lags behind' }, { text: 'Sales leads' }],
      deptCompletion: [
        { dept: 'Sales', total: 12, pct: 60, hours_learning: 20 },
        { dept: 'Tiny team', total: 2, pct: 10, hours_learning: 1 },
        { dept: 'Legal', total: 3, pct: 30, hours_learning: 2 },
        { dept: 'Ops', total: 4, pct: 50, hours_learning: 3 },
      ],
      recentUsers: [{ name: 'Secret Person' }],
    }),
  };
  const insights = { buildGroup: jest.fn(), buildComparison: jest.fn(), buildIndividual: jest.fn() };
  const insightsRepo = { learnersFiltered: jest.fn(), assignmentsFiltered: jest.fn().mockResolvedValue([]) };
  const intel = {
    inactivity: jest.fn().mockResolvedValue({ total: 30, inactive: 9 }),
    courseEffectiveness: jest.fn().mockResolvedValue([{ course_id: 5, name: 'Excel', enrolled: 10, lessons: 4, lesson_completions: 4, avg_score: 50, assessments: 0 }]),
  };
  const activity = { record: jest.fn().mockResolvedValue(undefined) };
  const repository = {
    courseRatings: jest.fn().mockResolvedValue(new Map()), firstAttemptPass: jest.fn().mockResolvedValue(new Map()),
    overdue: jest.fn().mockResolvedValue(new Map()),
  };
  const runner = new AssistantRunnerService(
    analytics as never, insights as never, insightsRepo as never, {} as never, intel as never, repository as never,
    activity as never, {} as never, {} as never, {} as never,
  );
  const ctx: RunContext = {
    scope, user: { userId: 99, firstName: 'Ada', lastName: 'Admin', permissions } as never,
    permissions: new Set(permissions), pseudonyms: new Pseudonyms([{ id: 3, first_name: 'Priya', last_name: 'Sharma', email: 'p@x.test' }]),
    courses: new CourseRefs(), catalogue: [{ id: 5, public_id: 'c5', name: 'Excel', enrolled: 10 }],
    lists: { departments: ['Sales', 'Tiny team'], locations: [], levels: [] }, features: { community: true, leaderboard: true },
  };
  return { runner, ctx, analytics, insights, insightsRepo, intel, activity };
}

describe('AssistantRunnerService', () => {
  it('org_overview: merges small departments into Other when big enough, drops names and signals about them', async () => {
    const { runner, ctx } = setup();
    const run = await runner.run(call({ name: 'org_overview' }), ctx);
    const data = run.data as any;
    expect(data.departments.map((d: any) => d.department)).toEqual(['Sales', 'Other (smaller departments)']);
    expect(data.departments[1]).toEqual(expect.objectContaining({ learners: 9 }));
    expect(data.signals).toEqual(['Sales leads']);
    expect(JSON.stringify(data)).not.toContain('Secret Person');
    expect(data.courses_needing_attention).toEqual([{ ref: 'C1', name: 'Excel', flags: ['no assessment', 'low completion', 'low scores'] }]);
    expect(run.organizationId).toBe(7);
  });

  it('org_overview: without view_reports, no intelligence and no export', async () => {
    const { runner, ctx, intel } = setup(['view_dashboard']);
    const run = await runner.run(call({ name: 'org_overview' }), ctx);
    expect(intel.inactivity).not.toHaveBeenCalled();
    expect(run.blocks.every((b) => !b.export)).toBe(true);
  });

  it('group_report: a named group under five people is not reported', async () => {
    const { runner, ctx, insights, insightsRepo } = setup();
    insightsRepo.learnersFiltered.mockResolvedValue([{}, {}]);
    const run = await runner.run(call({ name: 'group_report', departments: ['Tiny team'], metrics: ['completion'] }), ctx);
    expect(insights.buildGroup).not.toHaveBeenCalled();
    expect(run.blocks).toEqual([]);
    expect(run.notes.join(' ')).toMatch(/fewer than 5 people/);
  });

  it('group_report: trainer names reach the model only as pseudonyms', async () => {
    const { runner, ctx, insights, insightsRepo } = setup();
    insightsRepo.learnersFiltered.mockResolvedValue(Array(6).fill({ department: 'Sales' }));
    insights.buildGroup.mockResolvedValue({
      reports: [{ key: 'trainer', title: 'Trainers', kpis: [{ label: 'Sessions', value: '4' }], columns: ['Trainer', 'Sessions'], rows: [['Priya Sharma', 4]], totalRows: 1 }],
    });
    const run = await runner.run(call({ name: 'group_report', departments: ['Sales'], metrics: ['trainer'] }), ctx);
    const wire = JSON.stringify(run.data);
    expect(wire).not.toContain('Priya');
    expect(wire).toContain('P-1');
  });

  it('comparison_report: hides small items from rows, charts and export', async () => {
    const { runner, ctx, insights } = setup();
    insights.buildComparison.mockResolvedValue({
      items: [{ key: 'Sales', label: 'Sales', members: 12 }, { key: 'Tiny team', label: 'Tiny team', members: 2 }],
      reports: [{ kpis: [{ label: 'Sales', value: '60%' }, { label: 'Tiny team', value: '10%' }] }],
    });
    const run = await runner.run(call({ name: 'comparison_report', by: 'department', members: ['Sales', 'Tiny team'], metrics: ['completion'] }), ctx);
    expect(JSON.stringify(run.data)).not.toContain('Tiny team');
    expect(JSON.stringify(run.blocks)).not.toContain('Tiny team');
  });

  it('individual_report: logs the view and names the person only in blocks', async () => {
    const { runner, ctx, insights, activity } = setup();
    insights.buildIndividual.mockResolvedValue({
      person: { id: 3, name: 'Priya Sharma', email: 'p@x.test' },
      report: { kpis: [{ label: 'Completed', value: '2' }], columns: ['Course'], rows: [['Excel', '100%', 'Completed', '90%', '2026-12-01']] },
      skillsReport: { kpis: [] },
    });
    const run = await runner.run(call({ name: 'individual_report', personId: 3, personRef: 'P-1' }), ctx);
    expect(JSON.stringify(run.data)).not.toMatch(/Priya|p@x/);
    expect(run.blocks[0].title).toBe('Learning report: Priya Sharma');
    expect(activity.record).toHaveBeenCalledWith(scope, expect.objectContaining({ type: 'ai_assistant.person_viewed', subjectType: 'user', subjectId: 3 }));
  });

  it('course_metrics: withholds rates under five learners', async () => {
    const { runner, ctx, insightsRepo } = setup();
    insightsRepo.assignmentsFiltered.mockResolvedValue([{ course_id: 5, is_complete: true, assigned_at: '2026-12-01', completed_at: '2026-12-02' }]);
    const run = await runner.run(call({ name: 'course_metrics', courseIds: [5], period: { key: 'all', window: 'all', range: null } }), ctx);
    expect((run.data as any).courses[0]).toEqual(expect.objectContaining({ enrolled: 1, completion_rate: null }));
  });
});

describe('motivation playbook', () => {
  it('is fixed text with a signal per practice and drops switched-off features', () => {
    expect(PLAYBOOK.every((p) => p.signal && p.how)).toBe(true);
    const keys = playbookFor('general', { community: false, leaderboard: false }).map((p) => p.key);
    expect(keys).not.toContain('social');
    expect(keys).not.toContain('recognition');
    expect(playbookFor('recognise', { community: true, leaderboard: true }).map((p) => p.key)).toEqual(['recognition', 'milestones']);
  });
});
