import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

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
});
