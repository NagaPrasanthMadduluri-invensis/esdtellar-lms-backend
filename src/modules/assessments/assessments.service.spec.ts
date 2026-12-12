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
    hasPassed: jest.fn().mockResolvedValue(false),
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
      { question_id: 1, selected_option_id: 11, is_correct: 1, answer_text: null },
      { question_id: 2, selected_option_id: null, is_correct: 1, answer_text: null },
      { question_id: 3, selected_option_id: null, is_correct: 1, answer_text: null },
    ]);
  });

  it('marks a multi-select with one of two correct options wrong, and drops foreign option ids', async () => {
    const { svc, repo } = makeService({ answerKey: jest.fn().mockResolvedValue(key) });
    const { result } = await svc.submitAttempt(scope, 3, 5, {
      answers: [{ question_id: 1, selected_option_id: 10, selected_option_ids: [999] }],
    } as any);
    expect(result.score).toBe(0);
    expect(repo.recordAttempt.mock.calls[0][1].answers[0]).toEqual({ question_id: 1, selected_option_id: 10, is_correct: 0, answer_text: null });
  });

  // D9 (AI tutor plan, owner 2026-12-12): the key only after a pass.
  it('withholds the answer key after a failed attempt but keeps right/wrong', async () => {
    const withExplanation = key.map((q) => ({ ...q, explanation: `why ${q.id}` }));
    const { svc } = makeService({ answerKey: jest.fn().mockResolvedValue(withExplanation) });
    const { result } = await svc.submitAttempt(scope, 3, 5, {
      answers: [{ question_id: 1, selected_option_ids: [10] }, { question_id: 2, answer: 'Paris' }],
    } as any);
    expect(result.is_passed).toBe(false);
    for (const q of result.questions_review) {
      expect(q).toEqual(expect.objectContaining({
        correct_option_id: null, correct_option_ids: [], correct_answer: null, correct_order: [], explanation: null,
      }));
    }
    expect(result.questions_review[0].selected_option_ids).toEqual([10]);
    expect(JSON.stringify(result)).not.toMatch(/Rome|why /);
  });

  it('reveals the key on a pass, and after a fail when the learner passed before', async () => {
    const pass = makeService({ answerKey: jest.fn().mockResolvedValue(key) });
    const passed = await pass.svc.submitAttempt(scope, 3, 5, {
      answers: [
        { question_id: 1, selected_option_ids: [10, 11] },
        { question_id: 2, answer: 'Rome' },
        { question_id: 3, answer: 'A = 1\nB = 2' },
      ],
    } as any);
    expect(passed.result.is_passed).toBe(true);
    expect(passed.result.questions_review[1].correct_answer).toBe('Rome');

    const before = makeService({ answerKey: jest.fn().mockResolvedValue(key), hasPassed: jest.fn().mockResolvedValue(true) });
    const failed = await before.svc.submitAttempt(scope, 3, 5, { answers: [] } as any);
    expect(failed.result.is_passed).toBe(false);
    expect(failed.result.questions_review[1].correct_answer).toBe('Rome');
    expect(before.repo.hasPassed).toHaveBeenCalledWith(scope, 5, 3);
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
      scope, 4, expect.objectContaining({ questionText: 'Which chart fits?' }),
      dto.options.map((o: object) => ({ ...o, correct_position: null })),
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

/* ── Ordering and free text (0111) ── */

function makeGradingService(repoOverrides: Record<string, any> = {}) {
  const repo = {
    findById: jest.fn().mockResolvedValue({ id: 3 }),
    findActiveWithCourse: jest.fn().mockResolvedValue({ id: 3, course_id: 11, passing_score: 60 }),
    isAssignedToCourse: jest.fn().mockResolvedValue(true),
    answerKey: jest.fn().mockResolvedValue([]),
    recordAttempt: jest.fn().mockResolvedValue(99),
    listQuestions: jest.fn().mockResolvedValue([]),
    listOptionsForAssessment: jest.fn().mockResolvedValue([]),
    countAttempts: jest.fn().mockResolvedValue(0),
    nextQuestionSortOrder: jest.fn().mockResolvedValue(1),
    createQuestion: jest.fn().mockResolvedValue({ id: 5 }),
    replaceOptions: jest.fn().mockResolvedValue(undefined),
    listOptionsForQuestion: jest.fn().mockResolvedValue([]),
    hasPassed: jest.fn().mockResolvedValue(false),
    ...repoOverrides,
  } as any;
  const certificates = { autoIssue: jest.fn().mockResolvedValue(null), courseHasCompletionRule: jest.fn().mockResolvedValue(false) } as any;
  const journeys = { onCourseProgress: jest.fn().mockResolvedValue(undefined) } as any;
  const competencies = { onCourseCompleted: jest.fn().mockResolvedValue(undefined) } as any;
  const gate = { assertUnlocked: jest.fn().mockResolvedValue(undefined) } as any;
  const noop = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) }) as any;
  const svc = new AssessmentsService(repo, certificates, journeys, gate, noop, competencies, noop);
  return { svc, repo, certificates, journeys, competencies };
}

describe('AssessmentsService ordering questions', () => {
  it('stores positions from the order sent, or from correct_position; refuses a bad set', async () => {
    const { svc, repo } = makeGradingService();
    await svc.addQuestion(scope, 3, {
      question_text: 'Order it', question_type: 'ordering',
      options: [{ option_text: 'First' }, { option_text: 'Second' }, { option_text: 'Third' }],
    } as any);
    expect(repo.replaceOptions.mock.calls[0][2]).toEqual([
      { option_text: 'First', is_correct: false, correct_position: 1 },
      { option_text: 'Second', is_correct: false, correct_position: 2 },
      { option_text: 'Third', is_correct: false, correct_position: 3 },
    ]);
    expect(repo.createQuestion.mock.calls[0][0]).toMatchObject({ correctAnswer: null, modelAnswer: null, maxLength: null });

    await svc.addQuestion(scope, 3, {
      question_text: 'Order it', question_type: 'ordering',
      options: [{ option_text: 'B', correct_position: 2 }, { option_text: 'A', correct_position: 1, is_correct: true }],
    } as any);
    expect(repo.replaceOptions.mock.calls[1][2].map((o: any) => [o.option_text, o.correct_position, o.is_correct])).toEqual([
      ['B', 2, false], ['A', 1, false],
    ]);

    for (const options of [
      [{ option_text: 'only' }],
      [{ option_text: 'A', correct_position: 1 }, { option_text: 'B' }],
      [{ option_text: 'A', correct_position: 1 }, { option_text: 'B', correct_position: 3 }],
    ]) {
      await expect(svc.addQuestion(scope, 3, { question_text: 'x', question_type: 'ordering', options } as any))
        .rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('never shows the learner correct_position, and lists the items alphabetically', async () => {
    const { svc } = makeGradingService({
      listQuestions: jest.fn().mockResolvedValue([{ id: 1, questionText: 'Order', questionType: 'ordering', correctAnswer: null }]),
      listOptionsForAssessment: jest.fn().mockResolvedValue([
        { id: 10, option_text: 'Zulu', question_id: 1 },
        { id: 11, option_text: 'Alpha', question_id: 1 },
        { id: 12, option_text: 'Mike', question_id: 1 },
      ]),
    });
    const view = await svc.getForLearner(scope, 3, 5);
    expect(view.questions[0].options.map((o: any) => o.option_text)).toEqual(['Alpha', 'Mike', 'Zulu']);
    expect(JSON.stringify(view)).not.toContain('correct_position');
  });

  it('scores the whole sequence or nothing, and stores the sequence given', async () => {
    const key = [{ id: 1, question_text: 'o', question_type: 'ordering', correct_answer: null, correct_option_id: null, correct_option_ids: [], option_ids: [10, 11, 12], ordered_option_ids: [12, 10, 11] }];
    const { svc, repo, certificates } = makeGradingService({ answerKey: jest.fn().mockResolvedValue(key) });
    const wrong = await svc.submitAttempt(scope, 3, 5, { answers: [{ question_id: 1, ordered_option_ids: [12, 11, 10] }] } as any);
    expect(wrong.result).toEqual(expect.objectContaining({ score: 0, is_passed: false, status: 'graded' }));
    // A foreign id is dropped, so the sequence is short and wrong.
    const foreign = await svc.submitAttempt(scope, 3, 5, { answers: [{ question_id: 1, ordered_option_ids: [12, 10, 99] }] } as any);
    expect(foreign.result.score).toBe(0);
    const right = await svc.submitAttempt(scope, 3, 5, { answers: [{ question_id: 1, ordered_option_ids: [12, 10, 11] }] } as any);
    expect(right.result).toEqual(expect.objectContaining({ score: 1, percentage: 100, is_passed: true }));
    expect(right.result.questions_review[0]).toEqual(expect.objectContaining({ correct_order: [12, 10, 11], selected_order: [12, 10, 11] }));
    expect(repo.recordAttempt.mock.calls[2][1].answers[0]).toEqual({ question_id: 1, selected_option_id: 12, is_correct: 1, answer_text: '[12,10,11]' });
    expect(certificates.autoIssue).toHaveBeenCalledTimes(1);
  });
});

describe('AssessmentsService free text', () => {
  const key = [
    { id: 1, question_text: 'mcq', question_type: 'mcq', correct_answer: null, correct_option_id: 10, correct_option_ids: [10], option_ids: [10, 11], ordered_option_ids: [] },
    { id: 2, question_text: 'Explain', question_type: 'freetext', correct_answer: null, model_answer: 'The model', max_length: 20, correct_option_id: null, correct_option_ids: [], option_ids: [], ordered_option_ids: [] },
  ];

  it('creates with model_answer and the default cap; never stores a correct_answer', async () => {
    const { svc, repo } = makeGradingService();
    await svc.addQuestion(scope, 3, { question_text: 'Explain', question_type: 'freetext', correct_answer: 'x' } as any);
    expect(repo.createQuestion.mock.calls[0][0]).toMatchObject({ correctAnswer: null, modelAnswer: null, maxLength: 2000 });
    expect(repo.replaceOptions).not.toHaveBeenCalled();
    await svc.addQuestion(scope, 3, { question_text: 'Explain', question_type: 'freetext', model_answer: 'Because', max_length: 300 } as any);
    expect(repo.createQuestion.mock.calls[1][0]).toMatchObject({ modelAnswer: 'Because', maxLength: 300 });
  });

  it('keeps the stored cap and model answer on an update that omits them', async () => {
    const updateQuestionWithOptions = jest.fn().mockResolvedValue({ status: 'ok' });
    const { svc } = makeGradingService({
      updateQuestionWithOptions,
      getQuestion: jest.fn().mockResolvedValue({ id: 5, maxLength: 750 }),
    });
    await svc.updateQuestion(scope, 5, { question_text: 'Explain', question_type: 'freetext' } as any);
    expect(updateQuestionWithOptions.mock.calls[0][2]).toMatchObject({ maxLength: 750, modelAnswer: undefined });
    // Turning it into a fill-in-the-blank clears both.
    await svc.updateQuestion(scope, 5, { question_text: 'Blank', question_type: 'fillblank', correct_answer: 'x' } as any);
    expect(updateQuestionWithOptions.mock.calls[1][2]).toMatchObject({ maxLength: null, modelAnswer: null });
  });

  it('withholds model_answer from the learner view', async () => {
    const { svc } = makeGradingService({
      listQuestions: jest.fn().mockResolvedValue([{ id: 2, questionText: 'Explain', questionType: 'freetext', correctAnswer: null, modelAnswer: 'secret model', maxLength: 300 }]),
    });
    const view = await svc.getForLearner(scope, 3, 5);
    expect(view.questions[0]).not.toHaveProperty('model_answer');
    expect(view.questions[0].max_length).toBe(300);
    expect(JSON.stringify(view)).not.toContain('secret model');
  });

  it('records an answered attempt as pending_review: not passed, no completion, model answer withheld', async () => {
    const { svc, repo, certificates, journeys, competencies } = makeGradingService({ answerKey: jest.fn().mockResolvedValue(key) });
    const { result } = await svc.submitAttempt(scope, 3, 5, { answers: [{ question_id: 1, selected_option_id: 10 }, { question_id: 2, answer: '  My answer ' }] } as any);
    expect(result).toEqual(expect.objectContaining({ score: 1, percentage: 50, is_passed: false, status: 'pending_review', pending_review: true }));
    expect(repo.recordAttempt.mock.calls[0][1]).toMatchObject({ status: 'pending_review', isPassed: 0 });
    expect(repo.recordAttempt.mock.calls[0][1].answers[1]).toEqual({ question_id: 2, selected_option_id: null, is_correct: 0, answer_text: 'My answer' });
    expect(result.questions_review[1]).toEqual(expect.objectContaining({ is_pending: true, model_answer: null, correct_answer: null }));
    expect(JSON.stringify(result)).not.toContain('The model');
    expect(certificates.autoIssue).not.toHaveBeenCalled();
    expect(journeys.onCourseProgress).not.toHaveBeenCalled();
    expect(competencies.onCourseCompleted).not.toHaveBeenCalled();
  });

  it('a blank free-text answer needs no review; an over-long one is refused', async () => {
    const { svc, repo } = makeGradingService({ answerKey: jest.fn().mockResolvedValue(key) });
    const { result } = await svc.submitAttempt(scope, 3, 5, { answers: [{ question_id: 1, selected_option_id: 10 }, { question_id: 2, answer: '   ' }] } as any);
    expect(result).toEqual(expect.objectContaining({ status: 'graded', percentage: 50, is_passed: false }));
    await expect(svc.submitAttempt(scope, 3, 5, { answers: [{ question_id: 2, answer: 'x'.repeat(21) }] } as any))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(repo.recordAttempt).toHaveBeenCalledTimes(1);
  });
});

describe('AssessmentsService.gradeAttempt', () => {
  const grader = { userId: 42 } as any;
  const attempt = { id: 7, user_id: 5, assessment_id: 3, course_id: 11, status: 'pending_review', total_questions: 2, passing_score: 60, score: 1, percentage: 50, is_passed: 0, first_name: 'A', last_name: 'B', email: 'a@b' };
  const answers = [
    { question_id: 1, question_type: 'mcq', answer_id: 1, answer_text: null, is_correct: 1 },
    { question_id: 2, question_type: 'freetext', answer_id: 2, answer_text: 'Mine', is_correct: 0 },
  ];

  it('404s a missing attempt and 409s a graded one', async () => {
    const missing = makeGradingService({ findAttempt: jest.fn().mockResolvedValue(null) });
    await expect(missing.svc.gradeAttempt(scope, 7, { answers: [] } as any, grader)).rejects.toBeInstanceOf(NotFoundException);
    const graded = makeGradingService({ findAttempt: jest.fn().mockResolvedValue({ ...attempt, status: 'graded' }) });
    await expect(graded.svc.gradeAttempt(scope, 7, { answers: [{ question_id: 2, is_correct: true }] } as any, grader)).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires a grade for every free-text answer and nothing else', async () => {
    const gradeAttempt = jest.fn();
    const { svc } = makeGradingService({
      findAttempt: jest.fn().mockResolvedValue(attempt),
      attemptAnswers: jest.fn().mockResolvedValue(answers),
      gradeAttempt,
    });
    for (const bad of [
      [{ question_id: 1, is_correct: true }],
      [{ question_id: 2, is_correct: true }, { question_id: 2, is_correct: false }],
      [{ question_id: 99, is_correct: true }],
    ]) {
      await expect(svc.gradeAttempt(scope, 7, { answers: bad } as any, grader)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(gradeAttempt).not.toHaveBeenCalled();
  });

  it('a passing grade fires the completion side effects once; a failing one fires none', async () => {
    const pass = makeGradingService({
      findAttempt: jest.fn().mockResolvedValue(attempt),
      attemptAnswers: jest.fn().mockResolvedValue(answers),
      gradeAttempt: jest.fn().mockResolvedValue({ score: 2, percentage: 100, is_passed: 1, graded_at: 'now' }),
    });
    const out = await pass.svc.gradeAttempt(scope, 7, { answers: [{ question_id: 2, is_correct: true, feedback: 'Good' }], feedback: 'Well done' } as any, grader);
    expect(pass.repo.gradeAttempt).toHaveBeenCalledWith(scope, 7, {
      grades: [{ questionId: 2, isCorrect: true, feedback: 'Good' }],
      feedback: 'Well done', gradedBy: 42, totalQuestions: 2, passingScore: 60,
    });
    expect(out.attempt).toEqual(expect.objectContaining({ status: 'graded', score: 2, percentage: 100, is_passed: true, graded_by: 42 }));
    expect(pass.certificates.autoIssue).toHaveBeenCalledTimes(1);
    expect(pass.certificates.autoIssue).toHaveBeenCalledWith(scope, 5, 11);
    expect(pass.journeys.onCourseProgress).toHaveBeenCalledTimes(1);
    expect(pass.competencies.onCourseCompleted).toHaveBeenCalledTimes(1);

    const fail = makeGradingService({
      findAttempt: jest.fn().mockResolvedValue(attempt),
      attemptAnswers: jest.fn().mockResolvedValue(answers),
      gradeAttempt: jest.fn().mockResolvedValue({ score: 1, percentage: 50, is_passed: 0, graded_at: 'now' }),
    });
    const failed = await fail.svc.gradeAttempt(scope, 7, { answers: [{ question_id: 2, is_correct: false }] } as any, grader);
    expect(failed.attempt.is_passed).toBe(false);
    expect(fail.certificates.autoIssue).not.toHaveBeenCalled();
  });

  it('a grade that lost the race is a 409 and fires nothing', async () => {
    const { svc, certificates } = makeGradingService({
      findAttempt: jest.fn().mockResolvedValue(attempt),
      attemptAnswers: jest.fn().mockResolvedValue(answers),
      gradeAttempt: jest.fn().mockResolvedValue(null),
    });
    await expect(svc.gradeAttempt(scope, 7, { answers: [{ question_id: 2, is_correct: true }] } as any, grader)).rejects.toBeInstanceOf(ConflictException);
    expect(certificates.autoIssue).not.toHaveBeenCalled();
  });
});
