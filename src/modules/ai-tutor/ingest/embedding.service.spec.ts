import { EmbeddingService } from './embedding.service';

const cfg = (over: Record<string, unknown> = {}) => ({
  enabled: true, apiKey: 'k', baseUrl: 'https://or.test/api/v1', timeoutMs: 1000, appTitle: 'T',
  embeddingModel: 'google/gemini-embedding-001', embeddingDims: 3, ...over,
});
function make(ai: Record<string, unknown>) {
  const config = { getOrThrow: () => ai, get: () => 'https://app.test' };
  const ledger = { record: jest.fn().mockResolvedValue(undefined) };
  return { service: new EmbeddingService(config as never, ledger as never), ledger };
}
const usage = { organizationId: 4, userId: null, feature: 'tutor_ingest' };

describe('EmbeddingService', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  it('is off without AI, a key or a model; never calls out', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as never;
    for (const over of [{ enabled: false }, { apiKey: '' }, { embeddingModel: 'TBD' }, { embeddingModel: '' }]) {
      const { service } = make(cfg(over));
      expect(service.isEnabled()).toBe(false);
      expect(await service.embed(['a'], usage)).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('batches ≤ 64 inputs, sends the ZDR policy and dimensions, orders by index, records usage', async () => {
    const bodies: Record<string, unknown>[] = [];
    global.fetch = jest.fn(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      bodies.push({ url, ...body });
      const data = (body.input as string[]).map((_, i) => ({ index: i, embedding: [i, 0, 1] })).reverse();
      return { ok: true, json: async () => ({ data, model: body.model, usage: { prompt_tokens: 10, cost: 0.001 } }) };
    }) as never;
    const { service, ledger } = make(cfg());
    const out = await service.embed(Array.from({ length: 70 }, (_, i) => `t${i}`), usage);
    expect(out).toHaveLength(70);
    expect(out![1]).toEqual([1, 0, 1]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual(expect.objectContaining({
      url: 'https://or.test/api/v1/embeddings', model: 'google/gemini-embedding-001', dimensions: 3,
      provider: { zdr: true, data_collection: 'deny', require_parameters: true }, usage: { include: true },
    }));
    expect((bodies[0].input as string[]).length).toBe(64);
    expect(ledger.record).toHaveBeenCalledWith(usage, expect.objectContaining({ inputTokens: 10, costUsd: 0.001 }));
  });

  it('returns null on HTTP errors, wrong counts, wrong sizes or a thrown fetch', async () => {
    const { service } = make(cfg());
    global.fetch = jest.fn(async () => ({ ok: false, status: 500, text: async () => 'boom' })) as never;
    expect(await service.embed(['a'], usage)).toBeNull();
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })) as never;
    expect(await service.embed(['a'], usage)).toBeNull();
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [{ index: 0, embedding: [1, 2] }] }) })) as never;
    expect(await service.embed(['a'], usage)).toBeNull();
    global.fetch = jest.fn(async () => { throw new Error('net'); }) as never;
    expect(await service.embed(['a'], usage)).toBeNull();
  });
});
