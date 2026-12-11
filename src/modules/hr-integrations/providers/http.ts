/**
 * The HTTP client every HR provider uses. Ported from the HRIS Hub
 * (src/lib/connectors/http.ts), trimmed to what the LMS needs:
 *  - retries ONLY temporary failures (timeouts, network, 429, 5xx), with
 *    backoff, honouring Retry-After; never 400/401/403/404;
 *  - spaces requests (each provider's rate limit);
 *  - turns failures into HrError codes the admin can act on.
 * It never logs a URL with a key in it or a response body.
 */
import { HrError, type HrErrorCode } from './errors';

export interface HrHttpOptions {
  provider: string;
  baseUrl: string;
  headers: Record<string, string>;
  minIntervalMs?: number;
  maxRetries?: number;
  timeoutMs?: number;
  /** Provider-specific status -> code (e.g. BambooHR 404 = wrong subdomain). */
  classify?: (status: number, path: string) => HrErrorCode | undefined;
  /** Extra values for the error text, e.g. the subdomain. */
  params?: Record<string, string>;
}

export interface HrRequest {
  method?: 'GET' | 'POST';
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HrHttp {
  private last = 0;

  constructor(private readonly opts: HrHttpOptions) {}

  get provider(): string {
    return this.opts.provider;
  }

  private url(path: string, query?: HrRequest['query']): string {
    const url = new URL(this.opts.baseUrl.replace(/\/$/, '') + '/' + path.replace(/^\//, ''));
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    return url.toString();
  }

  private async throttle(): Promise<void> {
    const wait = this.last + (this.opts.minIntervalMs ?? 0) - Date.now();
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
  }

  private error(code: HrErrorCode, status?: number, path = ''): HrError {
    const resource = path.split('?')[0].split('/').filter(Boolean)[0] ?? 'this data';
    return new HrError(code, { provider: this.opts.provider, resource, ...this.opts.params }, status);
  }

  async request<T>(path: string, req: HrRequest = {}): Promise<T> {
    const url = this.url(path, req.query);
    const maxRetries = this.opts.maxRetries ?? 3;
    for (let attempt = 1; ; attempt++) {
      await this.throttle();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 30_000);
      let res: Response;
      let text: string;
      try {
        res = await fetch(url, {
          method: req.method ?? 'GET',
          headers: {
            Accept: 'application/json',
            ...(req.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...this.opts.headers,
          },
          body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
          signal: ctrl.signal,
          redirect: 'error',
        });
        text = await res.text();
      } catch (e) {
        clearTimeout(timer);
        const aborted = e instanceof Error && e.name === 'AbortError';
        if (attempt <= maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw this.error(aborted ? 'TIMEOUT' : 'NETWORK_ERROR');
      }
      clearTimeout(timer);

      if (res.ok) {
        if (text.trim() === '') return null as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          throw this.error('BAD_RESPONSE', res.status, path);
        }
      }
      if (RETRYABLE.has(res.status) && attempt <= maxRetries) {
        const ra = retryAfterMs(res.headers.get('retry-after'));
        await sleep(Math.min(ra ?? backoff(attempt), 60_000));
        continue;
      }
      throw this.error(this.classify(res.status, path), res.status, path);
    }
  }

  get<T>(path: string, query?: HrRequest['query']): Promise<T> {
    return this.request<T>(path, { query });
  }

  private classify(status: number, path: string): HrErrorCode {
    const custom = this.opts.classify?.(status, path);
    if (custom) return custom;
    if (status === 401) return 'INVALID_API_KEY';
    if (status === 403) return 'NO_ACCESS';
    if (status === 429) return 'RATE_LIMITED';
    if (status === 408 || status === 504) return 'TIMEOUT';
    if (status >= 500) return 'PROVIDER_DOWN';
    return 'BAD_RESPONSE';
  }
}

function backoff(attempt: number): number {
  const base = Math.min(1000 * 2 ** (attempt - 1), 15_000);
  return base / 2 + Math.random() * (base / 2);
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const s = Number(header);
  if (Number.isFinite(s)) return s * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}
