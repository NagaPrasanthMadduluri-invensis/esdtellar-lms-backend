import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import { AssessmentsService } from './assessments.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as any;

function makeService(repoOverrides: Record<string, any> = {}) {
  const repo = {
    findById: jest.fn().mockResolvedValue({ id: 3 }),
    deleteAssessment: jest.fn().mockResolvedValue(undefined),
    findActiveWithCourse: jest
      .fn()
      .mockResolvedValue({ id: 3, course_id: 11, passing_score: 60 }),
    findWithCourseForPreview: jest
      .fn()
      .mockResolvedValue({ id: 3, course_id: 11, passing_score: 60, is_active: 0 }),
    isAssignedToCourse: jest.fn().mockResolvedValue(true),
    answerKey: jest.fn().mockResolvedValue([]),
    recordAttempt: jest.fn().mockResolvedValue(99),
    listQuestions: jest.fn().mockResolvedValue([]),
    listOptionsForAssessment: jest.fn().mockResolvedValue([]),
    countAttempts: jest.fn().mockResolvedValue(0),
    ...repoOverrides,
  } as any;
  const gate = { assertUnlocked: jest.fn().mockResolvedValue(undefined) } as any;
  const noop = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) }) as any;
  const svc = new AssessmentsService(repo, noop, noop, gate, noop, noop, noop);
  return { svc, repo };
}

describe('AssessmentsService.remove', () => {
  it('404s on a missing or foreign assessment and deletes nothing', async () => {
    const { svc, repo } = makeService({ findById: jest.fn().mockResolvedValue(null) });
    await expect(svc.remove(scope, 3)).rejects.toBeInstanceOf(NotFoundException);
    expect(repo.deleteAssessment).not.toHaveBeenCalled();
  });

  it('deletes its own assessment', async () => {
    const { svc, repo } = makeService();
    await svc.remove(scope, 3);
    expect(repo.deleteAssessment).toHaveBeenCalledWith(scope, 3);
  });
});

describe('AssessmentsService.submitAttempt', () => {
  const key = [
    { id: 1, question_text: 'ms', question_type: 'multiselect', correct_answer: null, correct_option_id: 11, correct_option_ids: [10, 11], option_ids: [10, 11, 12] },
    { id: 2, question_text: 'fb', question_type: 'fillblank', correct_answer: 'Rome', correct_option_id: null, correct_option_ids: [], option_ids: [] },
    { id: 3, question_text: 'm', question_type: 'matching', correct_answer: 'A = 1\nB = 2', correct_option_id: null, correct_option_ids: [], option_ids: [] },
  ];

  it('scores every type and counts option-less questions in the total', async () => {
    const { svc, repo } = makeService({ answerKey: jest.fn().mockResolvedValue(key) });
    const { result } = await svc.submitAttempt(scope, 3, 5, {
      answers: [
        { question_id: 1, selected_option_ids: [11, 10] },
        { question_id: 2, answer: ' rome ' },
        { question_id: 3, pairs: [{ left: 'A', right: '1' }, { left: 'B', right: '2' }] },
      ],
    } as any);
    expect(result).toEqual(expect.objectContaining({ score: 3, total_questions: 3, percentage: 100, is_passed: true }));
    expect(repo.recordAttempt.mock.calls[0][1].answers).toEqual([
      { question_id: 1, selected_option_id: 11, is_correct: 1 },
      { question_id: 2, selected_option_id: null, is_correct: 1 },
      { question_id: 3, selected_option_id: null, is_correct: 1 },
    ]);
  });

  it('marks a multi-select with one of two correct options wrong, and drops foreign option ids', async () => {
    const { svc, repo } = makeService({ answerKey: jest.fn().mockResolvedValue(key) });
    const { result } = await svc.submitAttempt(scope, 3, 5, {
      answers: [{ question_id: 1, selected_option_id: 10, selected_option_ids: [999] }],
    } as any);
    expect(result.score).toBe(0);
    expect(repo.recordAttempt.mock.calls[0][1].answers[0]).toEqual({ question_id: 1, selected_option_id: 10, is_correct: 0 });
  });
});

describe('AssessmentsService.getForLearner', () => {
  it('never hands the learner the fill-in or matching key', async () => {
    const { svc } = makeService({
      listQuestions: jest.fn().mockResolvedValue([
        { id: 1, questionType: 'fillblank', questionText: 'x', correctAnswer: 'Rome' },
        { id: 2, questionType: 'matching', questionText: 'y', correctAnswer: 'B = 2\nA = 1' },
      ]),
    });
    const { questions } = await svc.getForLearner(scope, 3, 5);
    expect(JSON.stringify(questions)).not.toMatch(/Rome/);
    expect(questions[0].correct_answer).toBeNull();
    expect(questions[1]).toEqual(expect.objectContaining({ correct_answer: null, match_left: ['B', 'A'], match_right: ['1', '2'] }));
  });
});

describe('AssessmentsService preview (§10.64)', () => {
  const key = [
    { id: 1, question_text: 'q', question_type: 'multiple_choice', correct_answer: null, correct_option_id: 11, correct_option_ids: [11], option_ids: [10, 11] },
    { id: 2, question_text: 'fb', question_type: 'fillblank', correct_answer: 'Rome', correct_option_id: null, correct_option_ids: [], option_ids: [] },
  ];

  it('grades a preview attempt like a real one and records nothing', async () => {
    const { svc, repo } = makeService({ answerKey: jest.fn().mockResolvedValue(key) });
    const { result } = await svc.previewAttempt(scope, 3, {
      answers: [{ question_id: 1, selected_option_id: 11 }, { question_id: 2, answer: 'Paris' }],
    } as any);
    expect(result).toEqual(expect.objectContaining({
      attempt_id: null, score: 1, total_questions: 2, percentage: 50, is_passed: false, passing_score: 60, preview: true,
    }));
    expect(result.questions_review.map((q: any) => q.is_correct)).toEqual([true, false]);
    expect(result.questions_review[1].correct_answer).toBe('Rome');
    expect(repo.recordAttempt).not.toHaveBeenCalled();
    // No enrolment or journey check: an admin is not assigned.
    expect(repo.isAssignedToCourse).not.toHaveBeenCalled();
  });

  it('a preview attempt and a real attempt score the same answers identically', async () => {
    const answers = { answers: [{ question_id: 1, selected_option_id: 11 }, { question_id: 2, answer: ' rome ' }] } as any;
    const a = makeService({ answerKey: jest.fn().mockResolvedValue(key) });
    const b = makeService({ answerKey: jest.fn().mockResolvedValue(key) });
    const real = (await a.svc.submitAttempt(scope, 3, 5, answers)).result;
    const preview = (await b.svc.previewAttempt(scope, 3, answers)).result;
    expect(preview.score).toBe(real.score);
    expect(preview.questions_review).toEqual(real.questions_review);
  });

  it('the preview read hides the answer key, and both 404 outside scope', async () => {
    const { svc } = makeService({
      listQuestions: jest.fn().mockResolvedValue([{ id: 2, questionText: 'fb', questionType: 'fillblank', correctAnswer: 'Rome' }]),
    });
    const r = await svc.previewForAdmin(scope, 3);
    expect(r.questions[0].correct_answer).toBeNull();
    expect(r).toEqual(expect.objectContaining({ attempt_count: 0, preview: true }));

    const missing = makeService({ findWithCourseForPreview: jest.fn().mockResolvedValue(null) });
    await expect(missing.svc.previewForAdmin(scope, 3)).rejects.toBeInstanceOf(NotFoundException);
    await expect(missing.svc.previewAttempt(scope, 3, { answers: [] } as any)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('AssessmentsService question edits once learners have answered', () => {
  const dto = {
    question_text: 'Which chart fits?',
    question_type: 'mcq',
    marks: 1,
    options: [
      { option_text: 'Scatter', is_correct: true },
      { option_text: 'Pie', is_correct: false },
    ],
  } as any;

  it('edits in one transactional call and returns the saved question', async () => {
    const { svc, repo } = makeService({
      updateQuestionWithOptions: jest.fn().mockResolvedValue({ status: 'ok' }),
      getQuestion: jest.fn().mockResolvedValue({ id: 4, questionText: 'Which chart fits?' }),
      listOptionsForQuestion: jest.fn().mockResolvedValue([]),
    });
    const out = await svc.updateQuestion(scope, 4, dto);
    expect(repo.updateQuestionWithOptions).toHaveBeenCalledWith(
      scope, 4, expect.objectContaining({ questionText: 'Which chart fits?' }), dto.options,
    );
    expect(out.question).toBeTruthy();
  });

  it('refuses with 409, not a 500, when the edit would drop a picked option', async () => {
    const { svc } = makeService({
      updateQuestionWithOptions: jest.fn().mockResolvedValue({ status: 'options-in-use', inUse: 3 }),
    });
    await expect(svc.updateQuestion(scope, 4, dto)).rejects.toThrow(/at least 3 options/);
  });

  it('404s on a question outside the organization', async () => {
    const { svc } = makeService({
      updateQuestionWithOptions: jest.fn().mockResolvedValue({ status: 'not-found' }),
    });
    await expect(svc.updateQuestion(scope, 4, dto)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('will not delete an answered question, and says why', async () => {
    const { svc, repo } = makeService({
      getQuestion: jest.fn().mockResolvedValue({ id: 4 }),
      countAnswersForQuestion: jest.fn().mockResolvedValue(2),
      deleteQuestion: jest.fn(),
    });
    await expect(svc.removeQuestion(scope, 4)).rejects.toBeInstanceOf(ConflictException);
    expect(repo.deleteQuestion).not.toHaveBeenCalled();
  });

  it('keeps a foreign question a silent no-op without counting its answers', async () => {
    const { svc, repo } = makeService({
      getQuestion: jest.fn().mockResolvedValue(null),
      countAnswersForQuestion: jest.fn(),
      deleteQuestion: jest.fn(),
    });
    await svc.removeQuestion(scope, 4);
    expect(repo.countAnswersForQuestion).not.toHaveBeenCalled();
    expect(repo.deleteQuestion).not.toHaveBeenCalled();
  });
});

describe('AssessmentsService question explanation and image', () => {
  const base = {
    question_text: 'q',
    question_type: 'fillblank',
    correct_answer: 'x',
  } as any;
  const stored = '/uploads/course-thumbnails/123e4567-e89b-12d3-a456-426614174000.png';

  it('rejects an image that is not one this server stored', async () => {
    const { svc, repo } = makeService({ createQuestion: jest.fn() });
    for (const bad of ['javascript:alert(1)', 'https://evil.example/a.png', '/uploads/avatars/x.png']) {
      await expect(
        svc.addQuestion(scope, 3, { ...base, image_url: bad }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(repo.createQuestion).not.toHaveBeenCalled();
  });

  it('stores explanation and image on create, null when omitted', async () => {
    const createQuestion = jest.fn().mockResolvedValue({ id: 5 });
    const { svc } = makeService({
      createQuestion,
      nextQuestionSortOrder: jest.fn().mockResolvedValue(1),
      listOptionsForQuestion: jest.fn().mockResolvedValue([]),
    });
    await svc.addQuestion(scope, 3, { ...base, explanation: 'Because', image_url: stored });
    expect(createQuestion.mock.calls[0][0]).toMatchObject({ explanation: 'Because', imageUrl: stored });
    await svc.addQuestion(scope, 3, base);
    expect(createQuestion.mock.calls[1][0]).toMatchObject({ explanation: null, imageUrl: null });
  });

  it('leaves them unchanged on update when omitted, clears on null', async () => {
    const updateQuestionWithOptions = jest.fn().mockResolvedValue({ status: 'ok' });
    const { svc } = makeService({
      updateQuestionWithOptions,
      getQuestion: jest.fn().mockResolvedValue({ id: 5 }),
      listOptionsForQuestion: jest.fn().mockResolvedValue([]),
    });
    await svc.updateQuestion(scope, 5, base);
    expect(updateQuestionWithOptions.mock.calls[0][2].explanation).toBeUndefined();
    expect(updateQuestionWithOptions.mock.calls[0][2].imageUrl).toBeUndefined();
    await svc.updateQuestion(scope, 5, { ...base, explanation: null, image_url: null });
    expect(updateQuestionWithOptions.mock.calls[1][2]).toMatchObject({ explanation: null, imageUrl: null });
  });

  it('withholds explanation from the learner view, reveals it in the review', async () => {
    const q = { id: 1, questionText: 'q', questionType: 'fillblank', correctAnswer: 'x', explanation: 'secret', imageUrl: stored };
    const { svc } = makeService({
      listQuestions: jest.fn().mockResolvedValue([q]),
      answerKey: jest.fn().mockResolvedValue([
        { id: 1, question_text: 'q', question_type: 'fillblank', correct_answer: 'x', explanation: 'secret', correct_option_id: null, correct_option_ids: [], option_ids: [] },
      ]),
    });
    const view = await svc.getForLearner(scope, 3, 5);
    expect(view.questions[0]).not.toHaveProperty('explanation');
    expect(view.questions[0].image_url).toBe(stored);
    const { result } = await svc.submitAttempt(scope, 3, 5, { answers: [{ question_id: 1, answer: 'x' }] } as any);
    expect(result.questions_review[0].explanation).toBe('secret');
  });
});
