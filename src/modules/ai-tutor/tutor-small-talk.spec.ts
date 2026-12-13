import { classifySmallTalk, smallTalkFollowups, smallTalkReply } from './tutor-small-talk';

describe('classifySmallTalk', () => {
  it.each([
    ['hi', 'greeting'],
    ['Hello!', 'greeting'],
    ['good morning sir', 'greeting'],
    ['hi i have one more doubt', 'greeting'],
    ['I have a doubt', 'greeting'],
    ['can I ask something?', 'greeting'],
    ['okay what you can do for me', 'capability'],
    ['what can you do?', 'capability'],
    ['So no AI', 'capability'],
    ['are you an AI?', 'capability'],
    ['who are you', 'capability'],
    ['thanks', 'thanks'],
    ['Thank you so much!', 'thanks'],
    ['ok', 'thanks'],
    ['got it, thanks', 'thanks'],
    ['bye', 'bye'],
  ])('%s → %s', (q, kind) => {
    expect(classifySmallTalk(q)).toBe(kind);
  });

  it.each([
    'Hi, what is escalation?',
    'hi i have a doubt about the escalation steps',
    'Why isn\'t silence treated as consent?',
    'what is introduction of this course ?',
    'what can you tell me about the risk owner',
    'ok so who is the risk owner',
    'No, I mean the second step',
    'And then?',
    'thanks, but what happens after escalation?',
    '',
  ])('%s → a real question', (q) => {
    expect(classifySmallTalk(q)).toBeNull();
  });
});

describe('small talk replies', () => {
  it('fixed text naming the lesson', () => {
    expect(smallTalkReply('greeting', 'Cab situation')).toBe('Hi! Ask me anything about "Cab situation", for example one of the questions below.');
    expect(smallTalkReply('capability', 'Cab situation')).toContain('only from the course');
  });

  it('follow-ups from section titles, de-duplicated, at most 3, each ≤ 90 characters', () => {
    expect(smallTalkFollowups('Cab situation', ['Consent', 'consent', 'Cab situation', 'Reporting', 'Next'])).toEqual([
      'Summarise this lesson', 'What does the lesson say about Consent?', 'What does the lesson say about Reporting?',
    ]);
    expect(smallTalkFollowups('L', [])).toEqual(['Summarise this lesson', 'What is this course about?']);
    expect(smallTalkFollowups('L', ['x'.repeat(80)]).every((q) => q.length <= 90)).toBe(true);
  });
});
