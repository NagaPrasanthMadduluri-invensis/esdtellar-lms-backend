import { allowedTools, resolvePeriod, validatePlan, type PlanContext } from './assistant-tools';

const ctx = (permissions: string[], extra: Partial<PlanContext> = {}): PlanContext => ({
  permissions: new Set(permissions),
  courseRefs: new Map([['C1', 11], ['C2', 22]]),
  personRefs: new Map([['P-1', 7]]),
  departments: ['Sales', 'Support'],
  locations: ['Pune'],
  levels: ['Senior'],
  today: '2026-12-13',
  ...extra,
});

describe('allowedTools (A2)', () => {
  it('follows the permissions of each tool page', () => {
    expect(allowedTools(new Set(['view_dashboard']))).toEqual(['org_overview', 'motivation_playbook']);
    expect(allowedTools(new Set(['view_reports']))).toEqual(expect.arrayContaining(['group_report', 'comparison_report', 'course_metrics', 'mandatory_progress', 'individual_report', 'engagement_patterns']));
    expect(allowedTools(new Set(['upload_content']))).toContain('course_content_check');
    expect(allowedTools(new Set(['view_reports']))).not.toContain('course_content_check');
  });
});

describe('resolvePeriod', () => {
  it('turns rolling periods into custom ranges', () => {
    expect(resolvePeriod({ period: 'last_30_days' }, '2026-12-13')).toEqual({ key: 'last_30_days', window: 'custom', range: { from: '2026-11-14', to: '2026-12-13' } });
    expect(resolvePeriod({ period: 'this_quarter' }, '2026-12-13')).toEqual({ key: 'this_quarter', window: 'custom', range: { from: '2026-10-01', to: '2026-12-13' } });
    expect(resolvePeriod({ period: 'nonsense' }, '2026-12-13').window).toBe('year');
  });

  it('rejects a custom range that runs backwards', () => {
    expect(() => resolvePeriod({ period: 'custom', from: '2026-12-01', to: '2026-11-01' }, '2026-12-13')).toThrow();
  });
});

describe('validatePlan', () => {
  it('refuses unknown tools and tools outside the role', () => {
    const out = validatePlan([{ name: 'run_sql' }, { name: 'group_report' }, { name: 'org_overview' }], ctx(['view_dashboard']));
    expect(out.calls.map((c) => c.name)).toEqual(['org_overview']);
    expect(out.refused).toEqual([
      expect.objectContaining({ tool: 'run_sql' }),
      expect.objectContaining({ tool: 'group_report', reason: expect.stringMatching(/can't open Reports/) }),
    ]);
  });

  it('keeps at most four tools', () => {
    const out = validatePlan(Array(6).fill(0).map((_, i) => ({ name: 'group_report', departments: [i % 2 ? 'Sales' : 'Support'], metrics: [['completion', 'hours', 'assessment', 'attendance', 'trainer', 'completion'][i]] })), ctx(['view_reports']));
    expect(out.calls.length).toBeLessThanOrEqual(4);
  });

  it('matches org lists case-insensitively and notes unknown groups', () => {
    const out = validatePlan([{ name: 'group_report', departments: ['sales', 'Marketing'] }], ctx(['view_reports']));
    expect(out.calls[0].departments).toEqual(['Sales']);
    expect(out.notes.join(' ')).toMatch(/no department called "Marketing"/);
  });

  it('refuses a group report when every named group is unknown', () => {
    const out = validatePlan([{ name: 'group_report', departments: ['Marketing'] }], ctx(['view_reports']));
    expect(out.calls).toEqual([]);
  });

  it('maps course refs and ignores refs it never issued', () => {
    const out = validatePlan([{ name: 'course_metrics', course_refs: ['C2', 'C9'] }], ctx(['view_reports']));
    expect(out.calls[0].courseIds).toEqual([22]);
  });

  it('needs a known person for an individual report', () => {
    expect(validatePlan([{ name: 'individual_report', person_ref: 'P-9' }], ctx(['view_reports'])).calls).toEqual([]);
    expect(validatePlan([{ name: 'individual_report', person_ref: 'P-1' }], ctx(['view_reports'])).calls[0].personId).toBe(7);
  });

  it('needs exactly one course for a content check', () => {
    expect(validatePlan([{ name: 'course_content_check', course_refs: ['C1'] }], ctx(['manage_courses'])).calls[0].courseIds).toEqual([11]);
    expect(validatePlan([{ name: 'course_content_check', course_refs: [] }], ctx(['manage_courses'])).calls).toEqual([]);
  });

  it('lists all courses, or the lessons of at most three', () => {
    expect(validatePlan([{ name: 'course_list', course_refs: ['all'] }], ctx(['manage_courses'])).calls[0]).toEqual(expect.objectContaining({ allCourses: true, courseIds: [] }));
    expect(validatePlan([{ name: 'course_list', course_refs: ['C1'] }], ctx(['view_reports'])).calls[0]).toEqual(expect.objectContaining({ allCourses: false, courseIds: [11] }));
    expect(validatePlan([{ name: 'course_list' }], ctx(['view_dashboard'])).calls).toEqual([]);
  });

  it('tolerates junk', () => {
    expect(validatePlan('nope', ctx(['view_reports'])).calls).toEqual([]);
    expect(validatePlan([null, 3, { name: 42 }], ctx(['view_reports'])).calls).toEqual([]);
  });
});
