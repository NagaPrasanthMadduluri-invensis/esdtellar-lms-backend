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
  /**
   * The minimal record a 410 for a stopped or expired progress share carries
   * (learner name, dates), so the manager's page can say whose share ended.
   */
  share?: Record<string, unknown>;
  /** Learning history import (0132): the columns a file lacks, and the headers it has. */
  missing?: string[];
  headers?: string[];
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

    const { message, code, errors, share, resets_at, missing, headers } = payload as {
      message?: string | string[];
      code?: unknown;
      errors?: unknown;
      share?: unknown;
      resets_at?: unknown;
      missing?: unknown;
      headers?: unknown;
    };
    // A service may throw `new XException({ message, code })` so the client can
    // branch on something that is not prose. Besides those, only a plain-object
    // `errors` (field -> messages, e.g. a refused date range) and, on a 410
    // only, the allow-listed keys of `share` (the ended progress share) are
    // passed through, so no future thrower can widen the body by accident.
    const withCode = typeof code === 'string' ? { code } : {};
    const minimalShare =
      exception.getStatus() === HttpStatus.GONE ? toMinimalShare(share) : null;
    const withShare = minimalShare ? { share: minimalShare } : {};
    // On a 429 only: when a daily allowance comes back (AI tutor), as an ISO
    // instant. Anything that isn't one is dropped.
    const withReset =
      exception.getStatus() === HttpStatus.TOO_MANY_REQUESTS &&
      typeof resets_at === 'string' &&
      !Number.isNaN(Date.parse(resets_at))
        ? { resets_at }
        : {};

    // On a 400 with a history import code only (0132): the columns the file
    // lacks and the headers it has, so the admin can match them by hand. Plain
    // string lists, capped.
    const isImport = exception.getStatus() === HttpStatus.BAD_REQUEST && typeof code === 'string' && code.startsWith('IMPORT_');
    const withColumns = isImport
      ? {
          ...(stringList(missing) ? { missing: stringList(missing)! } : {}),
          ...(stringList(headers) ? { headers: stringList(headers)! } : {}),
        }
      : {};

    // class-validator returns one string per failed constraint.
    if (Array.isArray(message)) {
      return { message: message[0] ?? 'Validation failed', ...withCode, errors: group(message) };
    }
    const fieldErrors = isPlainObject(errors) ? toFieldErrors(errors) : null;
    return {
      message: message ?? exception.message,
      ...withCode,
      ...(fieldErrors ? { errors: fieldErrors } : {}),
      ...withShare,
      ...withReset,
      ...withColumns,
    };
  }
}

/** The only keys a 410 `share` may carry. Anything else is dropped. */
const SHARE_KEYS = ['from', 'to', 'expiresAt', 'stoppedAt'] as const;

/**
 * The 410 `share`, reduced to `learner.name`, `from`, `to`, `expiresAt` and
 * `stoppedAt` (each a string or null). Null when nothing usable is left.
 */
function toMinimalShare(share: unknown): Record<string, unknown> | null {
  if (!isPlainObject(share)) return null;
  const out: Record<string, unknown> = {};
  const learner = share.learner;
  if (isPlainObject(learner) && typeof learner.name === 'string') {
    out.learner = { name: learner.name };
  }
  for (const key of SHARE_KEYS) {
    const value = share[key];
    if (typeof value === 'string' || value === null) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** A thrower's `{ field: message | message[] }`, as the envelope's `string[]` per field. */
function toFieldErrors(errors: Record<string, unknown>): Record<string, string[]> | null {
  const out: Record<string, string[]> = {};
  for (const [field, value] of Object.entries(errors)) {
    const list = (Array.isArray(value) ? value : [value]).filter(
      (m): m is string => typeof m === 'string',
    );
    if (list.length) out[field] = list;
  }
  return Object.keys(out).length ? out : null;
}

/** Buckets "field must be ..." constraint strings under their field name. */
function group(messages: string[]): Record<string, string[]> {
  return messages.reduce<Record<string, string[]>>((acc, message) => {
    const field = message.split(' ')[0] ?? '_';
    (acc[field] ??= []).push(message);
    return acc;
  }, {});
}

/** A list of strings (at most 200, each at most 200 characters), or null when it is not one. */
function stringList(v: unknown): string[] | null {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null;
  return (v as string[]).slice(0, 200).map((x) => x.slice(0, 200));
}
