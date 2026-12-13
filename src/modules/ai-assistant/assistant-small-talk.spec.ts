import { assistantSmallTalk, assistantSmallTalkReply } from './assistant-small-talk';

describe('assistant small talk', () => {
  it.each([
    ['Hi, HOw are you', 'greeting'], ['hello', 'greeting'], ['thanks!', 'thanks'], ['what can you do?', 'capability'], ['bye', 'bye'],
  ])('%s is %s', (text, kind) => {
    expect(assistantSmallTalk(text, false)).toBe(kind);
    expect(assistantSmallTalk(text, true)).toBe(kind);
  });

  it.each(['Hi, who is overdue?', 'hello, show completion by department', 'thanks, and Support?'])('%s is a question', (text) => {
    expect(assistantSmallTalk(text, false)).toBeNull();
  });

  it('leaves yes and no inside a chat to the planner', () => {
    expect(assistantSmallTalk('Yes please', true)).toBeNull();
    expect(assistantSmallTalk('no', true)).toBeNull();
    expect(assistantSmallTalk('yes', false)).toBe('thanks');
  });

  it('answers how are you, and lists what it can show', () => {
    expect(assistantSmallTalkReply('greeting', 'Hi, HOw are you', [])).toMatch(/doing well/);
    expect(assistantSmallTalkReply('greeting', 'hi', [])).not.toMatch(/doing well/);
    expect(assistantSmallTalkReply('capability', 'what can you do', ['x reports'])).toContain('- x reports');
  });
});
