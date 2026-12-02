import { limitBold, normalise, tidyAiOutput } from './tidy-ai-output';

describe('tidyAiOutput (owner rules, 2026-12-02)', () => {
  it('keeps one bold phrase per string and unwraps the rest', () => {
    expect(limitBold('Finish **Fire Safety** by **Friday** to earn **200 points**.'))
      .toBe('Finish **Fire Safety** by Friday to earn 200 points.');
    expect(limitBold('No bold here.')).toBe('No bold here.');
  });

  it('treats the same advice in other casing, punctuation or bold as the same', () => {
    expect(normalise('Finish **Fire Safety** this week!')).toBe(normalise('finish fire safety this week'));
  });

  it('drops a suggestion repeated anywhere in the report, keeping its first place', () => {
    const report = {
      growthAreas: [{ title: 'Close a gap', detail: 'x', action: 'Complete the Fire Safety course this week' }],
      plan: [
        { week: 1, theme: 'Start', actions: ['Complete the **Fire Safety** course this week', 'Book one live session on leadership'] },
        { week: 2, theme: 'Keep going', actions: ['Book one live session on leadership', 'Retake the quiz you did not pass'] },
      ],
    };
    const out = tidyAiOutput(report);
    expect(out.plan[0].actions).toEqual(['Book one live session on leadership']);
    expect(out.plan[1].actions).toEqual(['Retake the quiz you did not pass']);
    expect(out.growthAreas).toHaveLength(1);
  });

  it('never drops short labels or section objects', () => {
    const out = tidyAiOutput({
      sections: [{ heading: 'Momentum', body: 'b', points: ['Strong start'], tone: 'positive' }, { heading: 'Momentum', body: 'b', points: ['Strong start'], tone: 'positive' }],
    });
    expect(out.sections).toHaveLength(2);
    expect(out.sections[1].points).toEqual(['Strong start']);
  });
});
