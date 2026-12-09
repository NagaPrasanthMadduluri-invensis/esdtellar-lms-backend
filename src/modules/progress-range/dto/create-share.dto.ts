import { IsString, MaxLength } from 'class-validator';

/**
 * `POST /learner/progress/shares`: the range to share. Both dates are
 * required strings; the range rule (`range.ts`) decides whether they are
 * allowed and answers 422 with a code and the field that is wrong.
 */
export class CreateShareDto {
  @IsString({ message: 'from must be a date (YYYY-MM-DD)' })
  @MaxLength(10, { message: 'from must be a date (YYYY-MM-DD)' })
  from!: string;

  @IsString({ message: 'to must be a date (YYYY-MM-DD)' })
  @MaxLength(10, { message: 'to must be a date (YYYY-MM-DD)' })
  to!: string;
}
