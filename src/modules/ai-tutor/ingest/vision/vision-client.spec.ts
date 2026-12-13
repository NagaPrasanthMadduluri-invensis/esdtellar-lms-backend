import { imageBatchSchema, readImageBatch } from './vision-client';

const opts = {
  system: 'SYS', schemaName: 'pictures', labelKey: 'label', fields: ['kind', 'on_screen_text', 'visual'],
  intro: '2 picture(s) follow.', model: 'google/gemini-3.8-flash', usage: { organizationId: 7, userId: null, feature: 'tutor_ingest_vision' },
};

describe('vision client', () => {
  it('builds a strict schema of string fields', () => {
    expect(imageBatchSchema({ schemaName: 'frames', labelKey: 't', fields: ['kind', 'on_screen_text', 'visual'] })).toEqual({
      name: 'frames',
      schema: {
        type: 'object', additionalProperties: false, required: ['frames'],
        properties: { frames: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['t', 'kind', 'on_screen_text', 'visual'],
          properties: { t: { type: 'string' }, kind: { type: 'string' }, on_screen_text: { type: 'string' }, visual: { type: 'string' } },
        } } },
      },
    });
  });

  it('sends each picture after its label, low reasoning, no temperature, usage for the ledger; retries once', async () => {
    const completeJson = jest.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ pictures: [{ label: 'Picture 1', kind: 'chart', on_screen_text: 'A', visual: 'B' }] });
    const items = await readImageBatch({ completeJson } as never, [
      { label: 'Picture 1', mime: 'image/png', bytes: Buffer.from('a') },
      { label: 'Picture 2', mime: 'image/jpeg', bytes: Buffer.from('b') },
    ], opts);
    expect(items).toEqual([{ label: 'Picture 1', kind: 'chart', on_screen_text: 'A', visual: 'B' }]);
    expect(completeJson).toHaveBeenCalledTimes(2);
    const call = completeJson.mock.calls[0][0];
    expect(call).toEqual(expect.objectContaining({ system: 'SYS', model: 'google/gemini-3.8-flash', temperature: null, reasoning: { effort: 'low' }, usage: opts.usage }));
    expect(call.user).toEqual([
      { type: 'text', text: '2 picture(s) follow.' },
      { type: 'text', text: 'Picture 1' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('a').toString('base64')}` } },
      { type: 'text', text: 'Picture 2' },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${Buffer.from('b').toString('base64')}` } },
    ]);
  });

  it('null after two empty replies; no call for no pictures', async () => {
    const completeJson = jest.fn().mockResolvedValue({ pictures: [] });
    expect(await readImageBatch({ completeJson } as never, [{ label: 'Picture 1', mime: 'image/png', bytes: Buffer.from('a') }], opts)).toBeNull();
    expect(completeJson).toHaveBeenCalledTimes(2);
    expect(await readImageBatch({ completeJson } as never, [], opts)).toEqual([]);
    expect(completeJson).toHaveBeenCalledTimes(2);
  });
});
