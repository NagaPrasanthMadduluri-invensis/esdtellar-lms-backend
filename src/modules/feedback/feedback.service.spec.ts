import { FeedbackService } from './feedback.service';

const scope = { organizationId: 7, platformOrganizationId: 1 } as never;

function make(candidates: number[], session: unknown = { title: 'Negotiation Lab', trainer: 'R. Iyer', dates: '2026-11-05,2026-11-06,2026-12-02', date: '2026-11-05' }) {
  const repository = {
    feedbackRequestCandidates: jest.fn().mockResolvedValue(candidates),
    sessionFacts: jest.fn().mockResolvedValue(session),
  };
  const notifications = { notify: jest.fn() };
  return { service: new FeedbackService(repository as never, notifications as never), repository, notifications };
}

describe('FeedbackService.requestForSession', () => {
  it('asks every candidate once, in one notification, with the dates in words and a link to Surveys & feedback', async () => {
    const { service, notifications } = make([4, 5]);
    await expect(service.requestForSession(scope, 9)).resolves.toEqual({ requested: 2 });
    expect(notifications.notify).toHaveBeenCalledTimes(1);
    const n = notifications.notify.mock.calls[0][0];
    expect(n).toMatchObject({
      userIds: [4, 5], type: 'session_feedback_requested', title: 'How was "Negotiation Lab"?',
      link: '/surveys', subjectType: 'session', subjectId: 9,
    });
    expect(n.facts).toEqual(expect.arrayContaining([
      { label: 'Dates', value: '5th, 6th November and 2nd December 2026' },
      { label: 'Trainer', value: 'R. Iyer' },
    ]));
    // The trainer never learns who rated; the request says so.
    expect(n.body).toMatch(/never your name/);
  });

  it('asks nobody when everyone has rated or was already asked', async () => {
    const { service, notifications } = make([]);
    await expect(service.requestForSession(scope, 9)).resolves.toEqual({ requested: 0 });
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('never throws: a failure asks nobody', async () => {
    const { service, repository } = make([4]);
    repository.feedbackRequestCandidates.mockRejectedValue(new Error('db down'));
    await expect(service.requestForSession(scope, 9)).resolves.toEqual({ requested: 0 });
  });
});

describe('FeedbackService.listForAdmin', () => {
  it('names the learner, averages each response and the whole set', async () => {
    const repository = {
      listForAdmin: jest.fn().mockResolvedValue([{ id: 1, session_id: 9, session_title: 'Lab', session_date: '2026-11-05', trainer: 'R', user_id: 4, learner_name: 'Asha Rao', learner_email: 'a@x', department: 'Sales', rating_content: 4, rating_trainer: 5, rating_delivery: 3, comment: 'Good', created_at: '2026-11-06' }]),
      summaryForAdmin: jest.fn().mockResolvedValue({ total: 1, content: '4.0', trainer: '5.0', delivery: '3.0' }),
      sessionsWithFeedback: jest.fn().mockResolvedValue([{ id: 9, title: 'Lab', date: '2026-11-05', trainer: 'Asha', session_type: 'ILT', responses: 1, content: '4.0', trainer_rating: '5.0', delivery: '3.0' }]),
    };
    const service = new FeedbackService(repository as never, { notify: jest.fn() } as never);
    const out = await service.listForAdmin(scope, { limit: 50, offset: 0 });
    expect(out.responses[0]).toMatchObject({ learner_name: 'Asha Rao', average: 4, ratings: { content: 4, trainer: 5, delivery: 3 } });
    expect(out.summary).toEqual({ count: 1, content: 4, trainer: 5, delivery: 3, overall: 4 });
    // Each session carries its own averages and overall (the mean of the three).
    expect(out.sessions).toEqual([{
      id: 9, title: 'Lab', date: '2026-11-05', trainer: 'Asha', session_type: 'ILT', responses: 1,
      content: 4, trainer_rating: 5, delivery: 3, overall: 4,
    }]);
  });
});
