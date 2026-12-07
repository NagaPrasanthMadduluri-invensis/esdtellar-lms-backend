import {
  Injectable,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { HubEmployee } from './hris-plan';

export interface HubNamed {
  id: string;
  remote_id?: string | null;
  name?: string | null;
  remote_was_deleted?: boolean;
}

export interface HubCompany {
  id: string;
  name: string;
  slug?: string;
}

const PAGE_SIZE = 500;
/** A runaway guard: 200 pages x 500 = 100,000 records. */
const MAX_PAGES = 200;
const TIMEOUT_MS = 20_000;

/**
 * Reads the HRIS Hub's Unified API (its own README, §"For product
 * developers"): `Authorization: Bearer hrk_...`, `?company_id=`, cursor
 * pagination (`next`), and a uniform error envelope whose `message` is
 * written for people. That message is passed through, because it names the
 * fix ("Ask an admin to tick company X on this product's key").
 *
 * Reads only. Nothing here writes to the Hub.
 */
@Injectable()
export class HrisHubClient {
  private readonly baseUrl: string;

  constructor(config: ConfigService) {
    this.baseUrl = config.get<string>('hris.hubUrl') ?? '';
  }

  get configured(): boolean {
    return this.baseUrl !== '';
  }

  /** One company, to test a key and learn the company's name. */
  async company(apiKey: string, companyId: string): Promise<HubCompany> {
    const body = await this.get(apiKey, `companies/${encodeURIComponent(companyId)}`, {});
    const record = body as Partial<HubCompany> & { name?: string };
    return { id: String(record.id ?? companyId), name: String(record.name ?? companyId), slug: record.slug };
  }

  async employees(apiKey: string, companyId: string): Promise<HubEmployee[]> {
    return this.all<HubEmployee>(apiKey, 'employees', companyId);
  }

  async departments(apiKey: string, companyId: string): Promise<HubNamed[]> {
    return this.all<HubNamed>(apiKey, 'departments', companyId);
  }

  async locations(apiKey: string, companyId: string): Promise<HubNamed[]> {
    return this.all<HubNamed>(apiKey, 'locations', companyId);
  }

  private async all<T>(apiKey: string, path: string, companyId: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params: Record<string, string> = {
        company_id: companyId,
        page_size: String(PAGE_SIZE),
        // Leavers are reported, so deleted records are read too.
        include_deleted: 'true',
      };
      if (cursor) params.cursor = cursor;
      const body = (await this.get(apiKey, path, params)) as { results?: T[]; next?: string | null };
      out.push(...(body.results ?? []));
      cursor = body.next ?? null;
      if (!cursor) return out;
    }
    throw new UnprocessableEntityException(`The HRIS Hub returned more than ${MAX_PAGES * PAGE_SIZE} ${path}.`);
  }

  private async get(apiKey: string, path: string, params: Record<string, string>): Promise<unknown> {
    if (!this.configured) {
      throw new ServiceUnavailableException('HR sync is not set up on this server (HRIS_HUB_URL is empty).');
    }
    const url = new URL(`${this.baseUrl}/api/v1/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new ServiceUnavailableException('Could not reach the HRIS Hub. Check that it is running and try again.');
    }

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (response.ok) return body;

    const message = (body as { message?: unknown } | null)?.message;
    const hubSays = typeof message === 'string' && message.trim() ? message.trim() : null;
    if (response.status === 401) {
      throw new UnprocessableEntityException('The HRIS Hub rejected this API key. Check the key, or create a new one in the Hub.');
    }
    if (response.status === 403) {
      throw new UnprocessableEntityException(
        `${hubSays ?? 'This API key may not read that company.'} In the Hub, open Products & API keys and allow this company on the key.`,
      );
    }
    if (response.status === 404) {
      throw new UnprocessableEntityException(hubSays ?? 'The HRIS Hub does not know that company id.');
    }
    if (response.status >= 500) {
      throw new ServiceUnavailableException('The HRIS Hub had an error. Try again in a few minutes.');
    }
    throw new UnprocessableEntityException(hubSays ?? `The HRIS Hub refused the request (${response.status}).`);
  }
}
