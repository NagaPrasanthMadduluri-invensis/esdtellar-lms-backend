import { IsoTimestampClient, pgTimestamptzToIso, withIsoTimestamptz } from './iso-timestamps';

describe('pgTimestamptzToIso', () => {
  it.each([
    ['2026-12-09 04:30:00.123456+00', '2026-12-09T04:30:00.123456Z'],
    ['2026-12-09 04:30:00+00', '2026-12-09T04:30:00Z'],
    ['2026-12-09 10:00:00+05:30', '2026-12-09T04:30:00Z'],
    ['2026-12-10 00:30:00.5+05:30', '2026-12-09T19:00:00.5Z'],
    ['2026-12-09 20:00:00-04', '2026-12-10T00:00:00Z'],
    ['1900-01-01 00:00:00+05:53:28', '1899-12-31T18:06:32Z'],
  ])('%s -> %s', (input, out) => expect(pgTimestamptzToIso(input)).toBe(out));

  it.each(['infinity', '-infinity', '2026-12-09T04:30:00Z', 'garbage'])('passes %s through', (v) =>
    expect(pgTimestamptzToIso(v)).toBe(v),
  );
});

describe('withIsoTimestamptz', () => {
  it('answers 1184 with the ISO parser and delegates every other type', () => {
    const inner = { getTypeParser: jest.fn().mockReturnValue('inner') };
    const types = withIsoTimestamptz(inner);
    expect(types.getTypeParser(1184)).toBe(pgTimestamptzToIso);
    expect(inner.getTypeParser).not.toHaveBeenCalled();
    expect(types.getTypeParser(1082, 'text')).toBe('inner');
    expect(types.getTypeParser(1114)).toBe('inner');
    expect(inner.getTypeParser).toHaveBeenCalledWith(1082, 'text');
  });
});

describe('IsoTimestampClient.query', () => {
  const superQuery = jest.spyOn(Object.getPrototypeOf(IsoTimestampClient.prototype), 'query');
  beforeEach(() => superQuery.mockReset().mockReturnValue('ok'));
  afterAll(() => superQuery.mockRestore());

  it('wraps the types of a config object that carries them', () => {
    const client = new IsoTimestampClient();
    const inner = { getTypeParser: () => 'x' };
    client.query({ text: 'select 1', name: 'q', types: inner }, [1]);
    const [config, values] = superQuery.mock.calls[0] as any[];
    expect(config.text).toBe('select 1');
    expect(config.name).toBe('q');
    expect(config.types.getTypeParser(1184)).toBe(pgTimestamptzToIso);
    expect(config.types.getTypeParser(23)).toBe('x');
    expect(values).toEqual([1]);
  });

  it('leaves a query string and a config without types alone', () => {
    const client = new IsoTimestampClient();
    client.query('select 1');
    const plain = { text: 'select 2' };
    client.query(plain);
    expect(superQuery.mock.calls[0][0]).toBe('select 1');
    expect(superQuery.mock.calls[1][0]).toBe(plain);
  });
});
