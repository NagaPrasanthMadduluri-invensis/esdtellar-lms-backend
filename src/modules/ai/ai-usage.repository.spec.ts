import { usageFromResponse } from './ai-usage.repository';
import { usageOf } from './ai-insights.service';

describe('usageFromResponse', () => {
  it('reads tokens, cost and the served model', () => {
    expect(usageFromResponse({ model: 'g/m-1', usage: { prompt_tokens: 1200, completion_tokens: 300, cost: 0.00042 } }, 'cfg')).toEqual({
      model: 'g/m-1', inputTokens: 1200, outputTokens: 300, costUsd: 0.00042,
    });
  });

  it('falls back to the requested model and zeros for missing or bad numbers', () => {
    expect(usageFromResponse({ usage: { prompt_tokens: 'x', completion_tokens: -4 } }, 'cfg')).toEqual({
      model: 'cfg', inputTokens: 0, outputTokens: 0, costUsd: 0,
    });
    expect(usageFromResponse({ choices: [] }, 'cfg')).toBeNull();
    expect(usageFromResponse(null, 'cfg')).toBeNull();
  });
});

describe('usageOf (insights ledger context)', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as any;
  it('tags a learner insight with that learner, anything else as org-level', () => {
    expect(usageOf(scope, 'learner=5 lens=skill_plan')).toEqual({ organizationId: 7, userId: 5, feature: 'learner_insights' });
    expect(usageOf(scope, 'org')).toEqual({ organizationId: 7, userId: null, feature: 'admin_insights' });
  });
});
