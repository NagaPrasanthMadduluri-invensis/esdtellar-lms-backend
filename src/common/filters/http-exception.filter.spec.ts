import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { HttpExceptionFilter } from './http-exception.filter';

function run(exception: unknown) {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({ method: 'GET', url: '/x', path: '/x' }),
    }),
  } as any;
  new HttpExceptionFilter().catch(exception, host);
  return { status: status.mock.calls[0][0], body: json.mock.calls[0][0] };
}

describe('HttpExceptionFilter envelope', () => {
  it('keeps a string code the service chose, next to the message', () => {
    const { status, body } = run(
      new ForbiddenException({ message: 'Locked.', code: 'COURSE_LOCKED_OVERDUE' }),
    );
    expect(status).toBe(403);
    expect(body).toEqual({ message: 'Locked.', code: 'COURSE_LOCKED_OVERDUE' });
  });

  it('passes a history import 400 its missing columns and headers, and nothing else', () => {
    const { body } = run(
      new BadRequestException({ message: 'Needs course.', code: 'IMPORT_MISSING_COLUMNS', missing: ['course'], headers: ['Email', 'Date'], secret: 'x' }),
    );
    expect(body).toEqual({ message: 'Needs course.', code: 'IMPORT_MISSING_COLUMNS', missing: ['course'], headers: ['Email', 'Date'] });
    // Any other code, or a non-list, does not widen the body.
    expect(run(new BadRequestException({ message: 'x', code: 'OTHER', missing: ['a'] })).body).toEqual({ message: 'x', code: 'OTHER' });
    expect(run(new BadRequestException({ message: 'x', code: 'IMPORT_NO_ROWS', headers: [1, 2] })).body).toEqual({ message: 'x', code: 'IMPORT_NO_ROWS' });
  });

  it('has no code key when none was thrown', () => {
    expect(run(new NotFoundException('Course not found')).body).toEqual({
      message: 'Course not found',
    });
  });

  it('ignores a non-string code', () => {
    const { body } = run(new ForbiddenException({ message: 'No.', code: 42 }));
    expect(body).toEqual({ message: 'No.' });
  });

  it('leaves validation errors grouped by field, unchanged', () => {
    const { body } = run(
      new BadRequestException({ message: ['reason must be longer', 'reason is required'] }),
    );
    expect(body.message).toBe('reason must be longer');
    expect(body.errors).toEqual({ reason: ['reason must be longer', 'reason is required'] });
    expect(body.code).toBeUndefined();
  });

  it('keeps a code with plain-object field errors, as string arrays', () => {
    const { status, body } = run(
      new UnprocessableEntityException({
        message: 'The range cannot end after today.',
        code: 'RANGE_FUTURE',
        errors: { to: 'The end date cannot be after today.' },
      }),
    );
    expect(status).toBe(422);
    expect(body).toEqual({
      message: 'The range cannot end after today.',
      code: 'RANGE_FUTURE',
      errors: { to: ['The end date cannot be after today.'] },
    });
  });

  it('keeps a plain-object share on a 410', () => {
    const share = { learner: { name: 'Asha Rao' }, from: '2026-11-10', to: '2026-12-09', expiresAt: 'x', stoppedAt: null };
    const { status, body } = run(
      new GoneException({ message: 'Stopped.', code: 'SHARE_STOPPED', share }),
    );
    expect(status).toBe(410);
    expect(body).toEqual({ message: 'Stopped.', code: 'SHARE_STOPPED', share });
  });

  it('passes share only on a 410, never on another status (F4)', () => {
    const share = { learner: { name: 'Asha Rao' }, from: '2026-11-10', to: '2026-12-09', expiresAt: 'x', stoppedAt: null };
    for (const exception of [
      new ForbiddenException({ message: 'No.', code: 'SHARE_NOT_YOUR_REPORT', share }),
      new NotFoundException({ message: 'Gone.', share }),
      new UnprocessableEntityException({ message: 'Bad.', share }),
    ]) {
      expect(run(exception).body.share).toBeUndefined();
    }
  });

  it('keeps only learner.name, from, to, expiresAt and stoppedAt of a 410 share (F4)', () => {
    const { body } = run(
      new GoneException({
        message: 'Expired.',
        code: 'SHARE_EXPIRED',
        share: {
          learner: { name: 'Asha Rao', id: 77, email: 'a@x' },
          from: '2026-11-10',
          to: '2026-12-09',
          expiresAt: 'x',
          stoppedAt: null,
          managerEmail: 'ravi@example.com',
          progress: { tiles: {} },
        },
      }),
    );
    expect(body.share).toEqual({
      learner: { name: 'Asha Rao' },
      from: '2026-11-10',
      to: '2026-12-09',
      expiresAt: 'x',
      stoppedAt: null,
    });
  });

  it('drops a 410 share with no allow-listed key, and non-string values (F4)', () => {
    expect(run(new GoneException({ message: 'Gone.', share: { secret: 'x' } })).body).toEqual({ message: 'Gone.' });
    const { body } = run(
      new GoneException({ message: 'Gone.', share: { from: 5, to: { a: 1 }, learner: 'Asha' , expiresAt: 'x' } }),
    );
    expect(body.share).toEqual({ expiresAt: 'x' });
  });

  it('drops unknown keys and non-object errors or share', () => {
    const { body } = run(
      new ForbiddenException({ message: 'No.', secret: 'x', errors: 'bad', share: ['x'] }),
    );
    expect(body).toEqual({ message: 'No.' });
  });

  it('passes resets_at only on a 429 and only as a date', () => {
    const at = '2026-12-12T18:30:00.000Z';
    expect(run(new HttpException({ message: 'Later.', code: 'TUTOR_LIMIT_REACHED', resets_at: at }, 429)).body)
      .toEqual({ message: 'Later.', code: 'TUTOR_LIMIT_REACHED', resets_at: at });
    expect(run(new HttpException({ message: 'x', resets_at: at }, 403)).body).not.toHaveProperty('resets_at');
    expect(run(new HttpException({ message: 'x', resets_at: 'soon' }, 429)).body).not.toHaveProperty('resets_at');
  });
});
