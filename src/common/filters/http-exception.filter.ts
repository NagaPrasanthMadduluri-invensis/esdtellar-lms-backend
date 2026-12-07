import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { AlertsService } from '@/modules/alerts/alerts.service';
import type { Request, Response } from 'express';

import { AUDIT_ERROR } from '@/modules/audit/audit.middleware';

interface ErrorBody {
  message: string;
  /** A stable machine code, present only when the thrower chose one. */
  code?: string;
  errors?: Record<string, string[]>;
}

/**
 * Normalises every error to `{ message, code?, errors? }`.
 *
 * That is exactly the shape the legacy `err()` helper produced, and
 * `client/lib/api-client.js` reads `data.message` to build its ApiError. Nest's
 * default envelope (`{ statusCode, message, error }`, with `message` as a string
 * ARRAY for validation failures) would have broken that contract silently.
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  /** Optional so tests can construct the filter bare; main.ts passes it (§10.50). */
  constructor(private readonly alerts?: AlertsService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const body = this.toBody(exception);

    /*
     * Leave the message where the audit middleware can find it.
     *
     * That middleware records on `res.on('finish')`, by which point the
     * exception is long gone — it only has a status code. A row saying
     * "403" without saying what was refused sends whoever reads it back to
     * the application logs, which is the trip the audit log exists to save.
     *
     * A symbol key, so it cannot collide with anything Express or a library
     * puts on the request, and the middleware is the only reader.
     */
    (request as unknown as Record<symbol, unknown>)[AUDIT_ERROR] =
      typeof body?.message === 'string' ? body.message : undefined;

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      // Log the cause server-side; never leak internals to the caller.
      this.logger.error(
        `${request.method} ${request.url} -> ${status}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
      // Only UNEXPECTED failures count toward the Cliq burst alert: a
      // deliberate 503 (e.g. R2 not configured) is a known state, not a crash.
      if (!(exception instanceof HttpException)) {
        const route = (request as unknown as { route?: { path?: string } }).route?.path ?? request.path;
        this.alerts?.recordServerError(
          `${request.method} ${route}`,
          exception instanceof Error ? exception.name : 'Error',
        );
      }
    }

    response.status(status).json(body);
  }

  /**
   * An `HttpException` was constructed deliberately, so its message is text the
   * author chose to show a caller — including at 5xx, where a
   * ServiceUnavailableException needs to say *what* is unavailable and why.
   * Masking those made a misconfigured server indistinguishable from a crash.
   *
   * Anything that is NOT an HttpException is an unexpected failure — a driver
   * error, a TypeError — whose message may carry connection strings or schema
   * detail. Those are still replaced wholesale, which is what §8.3 is for.
   */
  private toBody(exception: unknown): ErrorBody {
    if (!(exception instanceof HttpException)) {
      return { message: 'Internal server error' };
    }

    const payload = exception.getResponse();

    if (typeof payload === 'string') return { message: payload };

    const { message, code } = payload as { message?: string | string[]; code?: unknown };
    // A service may throw `new XException({ message, code })` so the client can
    // branch on something that is not prose. Nothing else is passed through.
    const withCode = typeof code === 'string' ? { code } : {};

    // class-validator returns one string per failed constraint.
    if (Array.isArray(message)) {
      return { message: message[0] ?? 'Validation failed', ...withCode, errors: group(message) };
    }
    return { message: message ?? exception.message, ...withCode };
  }
}

/** Buckets "field must be ..." constraint strings under their field name. */
function group(messages: string[]): Record<string, string[]> {
  return messages.reduce<Record<string, string[]>>((acc, message) => {
    const field = message.split(' ')[0] ?? '_';
    (acc[field] ??= []).push(message);
    return acc;
  }, {});
}
