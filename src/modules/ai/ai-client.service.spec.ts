import { AI_PROVIDER_POLICY, AiClientService } from './ai-client.service';
import { AiInsightsService } from './ai-insights.service';

const enabledAi = {
  enabled: true,
  apiKey: 'sk-test',
  model: 'deepseek/deepseek-v4-pro',
  baseUrl: 'https://openrouter.ai/api/v1',
  timeoutMs: 30000,
  maxOutputTokens: 1500,
  appTitle: 'Spectra LMS',
};
const disabledAi = { ...enabledAi, enabled: false };
const noKeyAi = { ...enabledAi, apiKey: '' };

function makeConfig(ai: Record<string, unknown>) {
  return {
    getOrThrow: (key: string) => (key === 'ai' ? ai : undefined),
    get: (key: string) =>
      key === 'clientOrigin' ? 'http://localhost:3000' : undefined,
  } as any;
}

describe('AiClientService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('is enabled only when switched on AND a key is present', () => {
    expect(new AiClientService(makeConfig(disabledAi)).isEnabled()).toBe(false);
    expect(new AiClientService(makeConfig(noKeyAi)).isEnabled()).toBe(false);
    expect(new AiClientService(makeConfig(enabledAi)).isEnabled()).toBe(true);
  });

  it('makes no external call and returns null when disabled', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch' as never);
    const svc = new AiClientService(makeConfig(disabledAi));
    await expect(svc.complete({ system: 's', user: 'u' })).resolves.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('posts to OpenRouter with auth + model and returns the content', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'hello' } }] }),
    } as never);
    const svc = new AiClientService(makeConfig(enabledAi));

    await expect(svc.complete({ system: 's', user: 'u' })).resolves.toBe('hello');

    const [url, init] = (fetchSpy.mock.calls[0] as unknown) as [string, any];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer sk-test');
    const body = JSON.parse(init.body);
    expect(body.model).toBe('deepseek/deepseek-v4-pro');
    expect(body.messages).toHaveLength(2);
  });

  it('transcribes through /audio/transcriptions: verbose_json, word timings, no language or temperature, ZDR that a pin cannot loosen', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({ text: 'hi', words: [], usage: { seconds: 3, cost: 0.001 } }),
    } as never);
    const record = jest.fn().mockResolvedValue(undefined);
    const svc = new AiClientService(makeConfig(enabledAi), { record } as never);
    const out = await svc.transcribe({
      model: 'qwen/qwen3-asr-1.7b', audioBase64: 'QUJD', format: 'mp3',
      provider: { only: ['deepinfra'], allow_fallbacks: false, zdr: false } as never,
      usage: { organizationId: 7, feature: 'tutor_ingest_video' },
    });
    expect(out).toEqual(expect.objectContaining({ text: 'hi' }));
    const [url, init] = (fetchSpy.mock.calls[0] as unknown) as [string, any];
    expect(url).toBe('https://openrouter.ai/api/v1/audio/transcriptions');
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      model: 'qwen/qwen3-asr-1.7b',
      input_audio: { data: 'QUJD', format: 'mp3' },
      response_format: 'verbose_json',
      timestamp_granularities: ['word', 'segment'],
      provider: { only: ['deepinfra'], allow_fallbacks: false, ...AI_PROVIDER_POLICY },
      usage: { include: true },
    });
    expect(record).toHaveBeenCalledWith({ organizationId: 7, feature: 'tutor_ingest_video' }, expect.objectContaining({ costUsd: 0.001 }));
  });

  it('sends image parts as a multimodal user message', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{}' } }] }),
    } as never);
    const svc = new AiClientService(makeConfig(enabledAi));
    const user = [{ type: 'text' as const, text: 'Frame at 00:10' }, { type: 'image_url' as const, image_url: { url: 'data:image/jpeg;base64,AA' } }];
    await svc.complete({ system: 's', user });
    const body = JSON.parse(((fetchSpy.mock.calls[0] as unknown) as [string, any])[1].body);
    expect(body.messages[1]).toEqual({ role: 'user', content: user });
  });

  it('always requires zero-retention hosts that do not collect data (the AI Terms promise)', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{}' } }] }),
    } as never);
    const svc = new AiClientService(makeConfig(enabledAi));
    await svc.complete({ system: 's', user: 'u', jsonSchema: { name: 'x', schema: { type: 'object' } } });
    const body = JSON.parse(((fetchSpy.mock.calls[0] as unknown) as [string, any])[1].body);
    expect(body.provider).toEqual({ zdr: true, data_collection: 'deny', require_parameters: true });
    expect(Object.isFrozen(AI_PROVIDER_POLICY)).toBe(true);
  });

  it('returns null on a non-ok response (never throws)', async () => {
    jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => 'rate limited',
    } as never);
    const svc = new AiClientService(makeConfig(enabledAi));
    await expect(svc.complete({ system: 's', user: 'u' })).resolves.toBeNull();
  });

  it('completeJson recovers JSON wrapped in prose / a code fence', async () => {
    jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'Sure!\n```json\n{"a":1}\n```' } }],
      }),
    } as never);
    const svc = new AiClientService(makeConfig(enabledAi));
    await expect(svc.completeJson({ system: 's', user: 'u' })).resolves.toEqual({
      a: 1,
    });
  });

  it('requests a json_schema response_format when a schema is given', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{}' } }] }),
    } as never);
    const svc = new AiClientService(makeConfig(enabledAi));

    await svc.complete({
      system: 's',
      user: 'u',
      jsonSchema: { name: 'rec', schema: { type: 'object' } },
    });

    const body = JSON.parse(((fetchSpy.mock.calls[0] as unknown) as [string, any])[1].body);
    expect(body.response_format.type).toBe('json_schema');
    expect(body.response_format.json_schema.name).toBe('rec');
  });
});

describe('AiInsightsService', () => {
  const scope = { organizationId: 7, platformOrganizationId: 1 } as any;

  it('stamps the configured model when storing an insight', async () => {
    const client = { model: 'deepseek/deepseek-v4-pro' } as any;
    const repo = { upsert: jest.fn().mockResolvedValue(undefined) } as any;
    const svc = new AiInsightsService(client, repo);

    await svc.storeInsight(scope, 'learner', 42, 'recommendations', { tips: [] });

    expect(repo.upsert).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        subjectType: 'learner',
        subjectId: 42,
        kind: 'recommendations',
        model: 'deepseek/deepseek-v4-pro',
      }),
    );
  });

  it('asks for usage and records tokens and cost for a call with a usage context, never the text', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({ model: 'g/m', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.001 } }),
    } as never);
    const ledger = { record: jest.fn().mockResolvedValue(undefined) };
    const svc = new AiClientService(makeConfig(enabledAi), ledger as any);
    await svc.complete({ system: 's', user: 'secret question', usage: { organizationId: 7, userId: 5, feature: 'tutor' } });
    const body = JSON.parse(((fetchSpy.mock.calls[0] as unknown) as [string, any])[1].body);
    expect(body.usage).toEqual({ include: true });
    expect(body).not.toHaveProperty('organizationId');
    expect(JSON.stringify(body)).not.toContain('"feature"');
    expect(ledger.record).toHaveBeenCalledWith(
      { organizationId: 7, userId: 5, feature: 'tutor' },
      { model: 'g/m', inputTokens: 10, outputTokens: 2, costUsd: 0.001 },
    );
    expect(JSON.stringify(ledger.record.mock.calls)).not.toContain('secret question');
  });

  it('a ledger failure never breaks the answer', async () => {
    jest.spyOn(global, 'fetch' as never).mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1 } }),
    } as never);
    const ledger = { record: jest.fn().mockRejectedValue(new Error('db down')) };
    const svc = new AiClientService(makeConfig(enabledAi), ledger as any);
    await expect(svc.complete({ system: 's', user: 'u', usage: { organizationId: 7, feature: 'tutor' } })).resolves.toBe('ok');
  });
});
