import { areaResult, contentFindings, isCovered, keyTerms, outcomeFindings, questionFindings, topFixes } from './assistant-quality';

describe('course quality rubric (doc 06 §4)', () => {
  const base = { medianDays: 6, overdue: null, firstPass: null, rating: null, funnel: [] };

  it('does not judge outcomes under five learners', () => {
    expect(outcomeFindings({ ...base, enrolled: 4, completed: 0 }).checked).toBe(false);
  });

  it('scores completion, drop-off, overdue, first pass and rating', () => {
    const out = outcomeFindings({
      enrolled: 10, completed: 2, medianDays: 9,
      overdue: { withDue: 10, overdue: 6 },
      firstPass: { learners: 8, firstPass: 3 },
      rating: { avg: 3.4, responses: 5 },
      funnel: [{ lessonId: 1, title: 'Intro', done: 9 }, { lessonId: 2, title: 'Deep dive', done: 4 }, { lessonId: 3, title: 'Wrap', done: 3 }],
    });
    expect(out.dropOff).toEqual({ lessonId: 2, title: 'Deep dive', points: 50 });
    expect(out.findings.map((f) => [f.severity, f.text])).toEqual([
      ['fix_first', 'Only 20% of enrolled learners finish'],
      ['fix_first', '50% of learners stop before "Deep dive"'],
      ['fix_first', '60% of assignments are overdue'],
      ['needs_a_look', 'Only 38% pass the assessment first time'],
      ['needs_a_look', 'Rated 3.4 of 5'],
    ]);
    expect(areaResult('outcomes', 'Outcomes', out.findings, out.evidence).status).toBe('fix_first');
  });

  it('is good when nothing is flagged', () => {
    const out = outcomeFindings({ ...base, enrolled: 10, completed: 9 });
    expect(areaResult('outcomes', 'Outcomes', out.findings, out.evidence).status).toBe('good');
  });

  it('flags question difficulty, unpicked options and uncovered questions', () => {
    const q = (over: object) => ({ questionId: 1, text: 'Q', answers: 20, correct: 10, options: 4, unpicked: 0, covered: true, lessonId: null, ...over });
    const out = questionFindings([q({ correct: 20 }), q({ correct: 2 }), q({ unpicked: 2 }), q({ covered: false, answers: 0 })], 1);
    expect(out.flagged.map((f) => f.issue)).toEqual([
      'too easy (over 95% correct)', 'too hard (under 30% correct)', '2 options nobody picks', 'no lesson seems to cover it',
    ]);
    expect(questionFindings([], 0).findings[0].text).toMatch(/no assessment/);
  });

  it('flags unread lessons, missing captions and lessons longer than stated', () => {
    const l = (over: object) => ({ lessonId: 1, title: 'L', contentType: 'article', minutes: 10, indexable: true, readable: 1, unreadable: 0, hasCaptions: false, estimatedMinutes: 8, ...over });
    const out = contentFindings([l({}), l({ lessonId: 2, readable: 0, unreadable: 1 }), l({ lessonId: 3, contentType: 'video' }), l({ lessonId: 4, estimatedMinutes: 40 })]);
    expect(out.findings.map((f) => [f.lessonId, f.severity])).toEqual([[2, 'needs_a_look'], [3, 'needs_a_look'], [4, 'needs_a_look']]);
  });

  it('puts fix-first and lesson-specific fixes on top', () => {
    const fixes = topFixes([
      { area: 'assessments', severity: 'needs_a_look', text: 'a' },
      { area: 'content', severity: 'fix_first', text: 'b' },
      { area: 'content', severity: 'needs_a_look', text: 'c', lessonId: 4 },
      { area: 'outcomes', severity: 'fix_first', text: 'd', lessonId: 2 },
    ]);
    expect(fixes.map((f) => f.text)).toEqual(['d', 'b', 'c']);
  });

  it('builds safe key terms and judges coverage', () => {
    expect(keyTerms("Which part of the ladder do you inspect? It's <b>rungs</b> & feet")).toEqual(['inspect', 'ladder', 'rungs', 'part', 'feet']);
    expect(keyTerms('a; DROP TABLE x--').every((t) => /^[a-z0-9]+$/.test(t))).toBe(true);
    expect(isCovered(3, 6)).toBe(true);
    expect(isCovered(2, 6)).toBe(false);
  });
});
