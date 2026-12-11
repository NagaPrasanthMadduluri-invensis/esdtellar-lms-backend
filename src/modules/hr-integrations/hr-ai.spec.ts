import { buildRequest, checkAnswer, type HrAiInput } from './hr-ai';

const input: HrAiInput = {
  providerName: 'BambooHR',
  catalogue: [
    { path: 'firstName', fill: 1, examples: ['A•••• (4 letters)'], distinct: 5 },
    { path: 'empNo', fill: 1, examples: ['4-digit number'], distinct: 5 },
    { path: 'dept', fill: 1, examples: ['E••• (4 letters)'], distinct: 2 },
  ],
  fields: [
    { key: 'first_name', from: 'firstName', origin: 'template' },
    { key: 'employee_id', from: null, origin: 'none' },
    { key: 'department', from: 'dept', origin: 'you' },
  ],
  values: {
    department: [
      { value: 'Engg', count: 3, match: null, origin: null },
      { value: 'Sales', count: 2, match: { id: 2, name: 'Sales' }, origin: 'auto' },
    ],
    location: [],
    job_level: [],
    status: [{ value: 'Sabbatical', count: 1, match: null, origin: null }],
  },
  lists: { department: [{ id: 1, name: 'Engineering' }, { id: 2, name: 'Sales' }], location: [], job_level: [] },
};

describe('AI suggestions for HR matching (phase 2)', () => {
  it('asks only about what is still open, with answers limited to real paths and the organization\'s own names', () => {
    const req = buildRequest(input);
    const ctx = JSON.parse(req.user);
    expect(ctx.lms_fields_to_fill.map((f: { key: string }) => f.key)).toEqual(['employee_id']);
    expect(ctx.values_to_match).toEqual([{ list: 'department', value: 'Engg' }, { list: 'status', value: 'Sabbatical' }]);
    const f = req.schema.properties.fields.items.properties;
    expect(f.key.enum).toEqual(['employee_id']);
    expect(f.from.enum).toEqual(['firstName', 'empNo', 'dept']);
    expect(req.schema.properties.values.items.properties.match.enum).toEqual(expect.arrayContaining(['Engineering', 'Sales', 'LEAVE']));
    // Masked shapes only.
    expect(req.user).toContain('A•••• (4 letters)');
  });

  it('keeps only open, real, confident suggestions and maps names to the organization\'s ids', () => {
    const out = checkAnswer(input, {
      fields: [
        { key: 'employee_id', from: 'empNo', confidence: 0.9, reason: 'Employee number.' },
        { key: 'first_name', from: 'empNo', confidence: 0.9, reason: 'already matched' },
        { key: 'employee_id', from: 'notAField', confidence: 0.99, reason: 'invented' },
      ],
      values: [
        { list: 'department', value: 'engg', match: 'engineering', confidence: 0.8, reason: 'Short for Engineering.' },
        { list: 'department', value: 'Sales', match: 'Sales', confidence: 0.9, reason: 'already matched' },
        { list: 'status', value: 'Sabbatical', match: 'LEAVE', confidence: 0.4, reason: 'unsure' },
        { list: 'department', value: 'Engg', match: 'Made Up Team', confidence: 0.99, reason: 'invented' },
      ],
    });
    expect(out.fields).toEqual([{ key: 'employee_id', from: 'empNo', confidence: 0.9, reason: 'Employee number.' }]);
    expect(out.values).toEqual([{ list: 'department', value: 'Engg', match: { id: 1, name: 'Engineering' }, confidence: 0.8, reason: 'Short for Engineering.' }]);
  });

  it('a missing or broken answer is simply no suggestions', () => {
    expect(checkAnswer(input, null)).toEqual({ fields: [], values: [] });
    expect(checkAnswer(input, { fields: [{ key: 1 as never }], values: 'x' as never })).toEqual({ fields: [], values: [] });
  });
});
