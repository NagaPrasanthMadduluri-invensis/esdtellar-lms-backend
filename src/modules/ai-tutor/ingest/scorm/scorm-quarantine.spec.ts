import { holdsAnswerKey, isAnswerKeyObject, isQuizFileName, isQuizMarker, isQuizTitle, QuizTally } from './scorm-quarantine';

describe('SCORM quarantine rules (doc 08)', () => {
  it.each([
    'correct', 'isCorrect', 'correctAnswer', 'correctAnswers', 'correctResponse', 'correctResponses',
    'correctResponsesPattern', 'correctResponsePatterns', 'correct_responses', 'answerKey', 'feedbackCorrect',
    'feedbackIncorrect', 'chosenFeedback', 'notChosenFeedback', 'tipsAndFeedback', 'matchTitle', 'cmi.interactions',
  ])('an object holding %s is quiz data', (key) => {
    expect(isAnswerKeyObject({ text: 'x', [key]: true })).toBe(true);
  });

  it('status correct/incorrect, and scoring next to answers', () => {
    expect(isAnswerKeyObject({ status: 'correct' })).toBe(true);
    expect(isAnswerKeyObject({ status: 'Incorrect' })).toBe(true);
    expect(isAnswerKeyObject({ status: 'published' })).toBe(false);
    expect(isAnswerKeyObject({ points: 5, choices: [] })).toBe(true);
    expect(isAnswerKeyObject({ points: 5, title: 'Leaderboard' })).toBe(false);
    expect(isAnswerKeyObject({ title: 'Plain', text: 'Nothing here' })).toBe(false);
  });

  it('looks deep for answer keys', () => {
    expect(holdsAnswerKey({ a: [{ b: { c: { isCorrect: false } } }] })).toBe(true);
    expect(holdsAnswerKey({ a: [{ b: 'correct' }] })).toBe(false);
  });

  it('file names, titles and markup names', () => {
    for (const f of ['questions.js', 'quiz.html', 'Quiz_1.html', 'assessment.htm', 'test.html', 'exam2.html', 'answers.json', 'a/b/question-bank.xml']) {
      expect(isQuizFileName(f)).toBe(true);
    }
    for (const f of ['testimonials.html', 'contest-rules.html', 'index.html', 'latest.html']) expect(isQuizFileName(f)).toBe(false);
    for (const t of ['Final Quiz', 'Knowledge check', 'Post-test', 'Module 3 assessment', 'Check your understanding']) expect(isQuizTitle(t)).toBe(true);
    for (const t of ['Testing your router', 'Contest rules', 'Escalation steps']) expect(isQuizTitle(t)).toBe(false);
    expect(isQuizMarker('slide question-card')).toBe(true);
    expect(isQuizMarker('content')).toBe(false);
  });

  it('words what was left out', () => {
    const t = new QuizTally();
    expect(t.reason()).toBeNull();
    t.questions = 10;
    expect(t.reason()).toBe('Left out 10 quiz questions.');
    t.parts = 1;
    expect(t.reason()).toBe('Left out 10 quiz questions and 1 other quiz part (quiz pages, forms or results slides).');
    t.questions = 0;
    t.parts = 2;
    expect(t.reason()).toBe('Left out 2 quiz parts (quiz pages, forms or results slides).');
    expect(t.total).toBe(2);
  });
});
