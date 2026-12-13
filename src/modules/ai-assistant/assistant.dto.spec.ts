import { ValidationPipe } from '@nestjs/common';

import { AskAssistantDto } from './assistant.dto';
import { reportContextHint } from './assistant-tools';

/** The same pipe settings as src/app.setup.ts. */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true, transformOptions: { enableImplicitConversion: false } });
const parse = (body: unknown) => pipe.transform(body, { type: 'body', metatype: AskAssistantDto }) as Promise<AskAssistantDto>;

describe('AskAssistantDto context.report', () => {
  it('accepts plain filter values and strips anything else (user ids, names, unknown keys)', async () => {
    const dto = await parse({
      message: 'Explain this report',
      context: {
        report: {
          scope: 'comparison', window: 'custom', from: '2026-09-01', to: '2026-11-30',
          departments: ['Sales', 'Support'], metrics: ['completion', 'hours'], group_by: 'location',
          user_id: 42, person: 'Asha Rao', items: ['Asha Rao'],
        },
        extra: 'x',
      },
    });
    expect(JSON.parse(JSON.stringify(dto.context))).toEqual({
      report: { scope: 'comparison', window: 'custom', from: '2026-09-01', to: '2026-11-30', departments: ['Sales', 'Support'], metrics: ['completion', 'hours'], group_by: 'location' },
    });
  });

  it('rejects values outside the lists and oversized arrays (400)', async () => {
    await expect(parse({ message: 'x', context: { report: { window: 'forever' } } })).rejects.toThrow();
    await expect(parse({ message: 'x', context: { report: { metrics: ['salary'] } } })).rejects.toThrow();
    await expect(parse({ message: 'x', context: { report: { from: 'yesterday' } } })).rejects.toThrow();
    await expect(parse({ message: 'x', context: { report: { departments: Array.from({ length: 21 }, (_, i) => `D${i}`) } } })).rejects.toThrow();
    await expect(parse({ message: 'x', context: { report: { departments: ['x'.repeat(121)] } } })).rejects.toThrow();
  });

  it('still takes course_id alone', async () => {
    const dto = await parse({ message: 'Review this course', context: { course_id: 'c7-pub' } });
    expect(dto.context?.course_id).toBe('c7-pub');
    expect(dto.context?.report).toBeUndefined();
  });
});

describe('reportContextHint', () => {
  const lists = { departments: ['Sales', 'Support'], locations: ['Pune'], levels: ['Senior'] };

  it('describes the filters with org-list names only', () => {
    expect(reportContextHint({
      scope: 'group', window: 'quarter', departments: ['sales', 'Asha Rao'], locations: ['Pune', 'Mars'], levels: ['Senior'],
      metrics: ['completion', 'salary'], group_by: 'job_level',
    }, lists)).toBe('The admin is looking at a group report with period last quarter; departments Sales; locations Pune; job levels Senior; metrics completion; grouped by job level. Use these filters when the question does not name others.');
  });

  it('uses a custom range only when both days are valid and in order', () => {
    expect(reportContextHint({ scope: 'analytics', window: 'custom', from: '2026-09-01', to: '2026-11-30' }, lists))
      .toBe('The admin is looking at Analytics with period 2026-09-01 to 2026-11-30. Use these filters when the question does not name others.');
    expect(reportContextHint({ scope: 'analytics', window: 'custom', from: '2026-12-01', to: '2026-11-30' }, lists))
      .toBe('The admin is looking at Analytics. Use these filters when the question does not name others.');
  });

  it('is null when nothing usable is left', () => {
    expect(reportContextHint(null, lists)).toBeNull();
    expect(reportContextHint({ departments: ['Nobody'], metrics: ['salary'] } as never, lists)).toBeNull();
  });
});
