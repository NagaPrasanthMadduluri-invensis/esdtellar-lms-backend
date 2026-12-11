/**
 * Plain-English HR connection errors, adapted from the HRIS Hub's catalogue
 * (hris-hub src/lib/core/errors.ts). Each says what happened, what to do and
 * who should do it, because the person reading it is an L&D admin, not a
 * developer.
 */

export type HrErrorCode =
  | 'INVALID_API_KEY'
  | 'WRONG_SUBDOMAIN'
  | 'NO_ACCESS'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'PROVIDER_DOWN'
  | 'BAD_RESPONSE';

export type HrFixOwner = 'You' | 'Your HR system admin' | 'Try again later';

interface Def {
  title: string;
  fix: string;
  who: HrFixOwner;
}

const ERRORS: Record<HrErrorCode, Def> = {
  INVALID_API_KEY: {
    title: '{provider} did not accept this key',
    fix: 'It may be mistyped, deleted, or from a different {provider} account. Create a new key in {provider} and paste it again.',
    who: 'You',
  },
  WRONG_SUBDOMAIN: {
    title: 'No {provider} account was found at "{subdomain}"',
    fix: 'Sign in to {provider} and copy the part of the address before ".{domain}". For https://acme.{domain} enter "acme".',
    who: 'You',
  },
  NO_ACCESS: {
    title: 'This {provider} key may not read {resource}',
    fix: 'Ask your {provider} administrator to give the key read access to employee data, then connect again.',
    who: 'Your HR system admin',
  },
  RATE_LIMITED: {
    title: '{provider} asked us to slow down',
    fix: 'Wait a few minutes and try again.',
    who: 'Try again later',
  },
  TIMEOUT: {
    title: '{provider} took too long to answer',
    fix: 'Try again in a few minutes. If it keeps happening, {provider} may be having problems.',
    who: 'Try again later',
  },
  NETWORK_ERROR: {
    title: 'Could not reach {provider}',
    fix: 'Check the details you entered and try again in a few minutes.',
    who: 'Try again later',
  },
  PROVIDER_DOWN: {
    title: '{provider} is having problems right now',
    fix: 'Nothing is wrong on your side. Try again later.',
    who: 'Try again later',
  },
  BAD_RESPONSE: {
    title: '{provider} answered in a way we did not expect',
    fix: 'Check the details you entered. If they are right, contact Edstellar support.',
    who: 'You',
  },
};

export type HrErrorParams = Record<string, string | number | undefined | null>;

function fill(template: string, params: HrErrorParams): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''));
}

export interface HrErrorView {
  code: HrErrorCode;
  title: string;
  fix: string;
  who: HrFixOwner;
}

export class HrError extends Error {
  readonly view: HrErrorView;

  constructor(
    readonly code: HrErrorCode,
    params: HrErrorParams = {},
    /** HTTP status the provider answered, when there was one. */
    readonly status?: number,
  ) {
    const def = ERRORS[code];
    const title = fill(def.title, params);
    super(title);
    this.view = { code, title, fix: fill(def.fix, params), who: def.who };
  }

  /** One sentence pair for an API error body: "Title. Fix" */
  get sentence(): string {
    return `${this.view.title}. ${this.view.fix}`;
  }
}

/** Anything thrown while talking to an HR system, as an HrError. */
export function toHrError(err: unknown, provider: string): HrError {
  if (err instanceof HrError) return err;
  return new HrError('NETWORK_ERROR', { provider });
}
