import {
  BadRequestException,
  Injectable,
  PayloadTooLargeException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { catchError, type Observable } from 'rxjs';

/**
 * The upload limit (D7) as the contract's 400 IMPORT_TOO_LARGE rather than
 * multer's 413. Listed BEFORE FileInterceptor so it wraps it.
 */
@Injectable()
export class ImportTooLargeInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((error: unknown) => {
        if (error instanceof PayloadTooLargeException) {
          throw new BadRequestException({ message: 'This file is larger than 20 MB. Split it into smaller files.', code: 'IMPORT_TOO_LARGE' });
        }
        throw error;
      }),
    );
  }
}
